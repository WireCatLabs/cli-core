import { CliError, isCliError } from "@wirecat/cli-base"
import type { FetchLike } from "@wirecat/cli-base/http"
import { describe, expect, it } from "vitest"
import type { BotAdapter, BotEvent, BotSendOptions } from "../cli/bot/port.js"
import type { Message } from "../domain/models.js"
import { type BotAdapterOptions, botAdapterCases } from "./index.js"

const HOOK = "https://bot.example/hook"

/** Each fault is one a real bot adapter had. */
interface Faults {
  /** `success: false` in a 200 is taken for done. */
  trusts200?: boolean
  /** Any broken answer is a plain failure. */
  brokenIsFailure?: boolean
  cancelIsCancelled?: boolean
  repeatsWrites?: boolean
  acceptsNoMessage?: boolean
  forgetsFile?: boolean
  sendsFilesApart?: boolean
  dropsButtons?: boolean
  silentOnPartialDelete?: boolean
  deletesAnyWebhook?: boolean
  keepsEmpty?: boolean
}

const messageOf = (id: string, text: string, more: Partial<Message> = {}): Message => ({
  id,
  chatId: "-100",
  senderId: "1",
  senderName: null,
  timestamp: "2026-12-01T10:00:00.000Z",
  editedAt: null,
  text,
  outgoing: true,
  attachments: [],
  replyTo: null,
  forwardedFrom: null,
  reactions: null,
  ...more,
})

const bot = (fetch: FetchLike, signal: AbortSignal, faults: Faults): BotAdapter => {
  const unknown = (why: string) =>
    faults.brokenIsFailure
      ? new CliError("invalid_response", why)
      : new CliError("outcome_unknown", why, { retryable: false })
  const once = async (path: string, body: object): Promise<Record<string, unknown>> => {
    let text: string
    let response: Response
    try {
      response = await fetch(`https://api.example/${path}`, { method: "POST", body: JSON.stringify(body), signal })
      text = await response.text()
    } catch {
      if (signal.aborted && faults.cancelIsCancelled) throw new CliError("cancelled", "stopped")
      throw unknown("no answer")
    }
    if (response.status >= 500) throw unknown(`a ${response.status}`)
    if (!response.ok) throw new CliError("permission_error", "refused")
    let answer: Record<string, unknown>
    try {
      answer = text === "" ? {} : JSON.parse(text)
    } catch {
      throw unknown("not JSON")
    }
    if (answer.success === false && !faults.trusts200) throw new CliError("provider_error", "refused")
    return answer
  }
  const call = (path: string, body: object) =>
    once(path, body).catch((error) => {
      if (faults.repeatsWrites) return once(path, body)
      throw error
    })
  const send = async (text: string, { attachments = [], buttons, ...rest }: BotSendOptions) => {
    const { id } = await call("send", {
      text,
      ...rest,
      files: attachments.map(({ name }) => name),
      ...(faults.dropsButtons ? {} : { buttons }),
    })
    if (!id && !faults.acceptsNoMessage) throw unknown("no message")
    return messageOf(String(id), text, {
      attachments: faults.forgetsFile ? [] : attachments.map(({ name }) => ({ kind: "file", name }) as never),
    })
  }
  return {
    me: async () => ({ id: "1", name: "Bot", username: null }),
    close: async () => {},
    send: async (_chat, text, options) => {
      const files = options.attachments ?? []
      if (files.length < 2) return send(text, options)
      if (!faults.sendsFilesApart) throw new CliError("validation_error", "one file at a time")
      const [first] = await Promise.all(files.map((file) => send(text, { ...options, attachments: [file] })))
      return first as Message
    },
    edit: async (_chat, id, text, { buttons, ...rest }) => {
      await call("edit", { id, text, ...rest, ...(faults.dropsButtons ? {} : { buttons }) })
      return messageOf(id, text)
    },
    delete: async (_chat, ids) => {
      const deleted: string[] = []
      for (const id of ids) {
        await call("delete", { id }).catch((error: unknown) => {
          if (!isCliError(error) || faults.silentOnPartialDelete) throw error
          throw new CliError(error.code, error.message, { ...error.details, deleted })
        })
        deleted.push(id)
      }
    },
    deleteWebhook: async (url) => {
      if (url !== HOOK && !faults.deletesAnyWebhook) throw new CliError("not_found", "not set")
      await call("unhook", {})
    },
  }
}

const cases = (faults: Faults = {}, more: Partial<BotAdapterOptions> = {}) =>
  botAdapterCases({
    connect: ({ fetch, signal }) => bot(fetch, signal, faults),
    answer: ({ url }) => Response.json(url.pathname === "/send" ? { success: true, id: "9" } : { success: true }),
    writes: ({ method }) => method === "POST",
    refusals: {
      "a 403": () => Response.json({ success: false }, { status: 403 }),
      "success: false in a 200": () => Response.json({ success: false }),
    },
    unnamed: { "success alone": () => Response.json({ success: true }) },
    chat: "-100",
    person: "5",
    message: String,
    webhook: HOOK,
    received: () => [
      { event: "message", message: { ...messageOf("1", "hi"), chatTitle: null } } satisfies BotEvent,
      {
        event: "message",
        message: {
          ...messageOf("2", ""),
          chatTitle: null,
          ...(faults.keepsEmpty ? {} : { providerMetadata: { kind: "order" } }),
        },
      } satisfies BotEvent,
    ],
    ...more,
  })

const failing = async (faults: Faults): Promise<string[]> => {
  const failed: string[] = []
  for (const { name, run } of cases(faults)) await run().catch(() => failed.push(name))
  return failed
}

describe("a bot adapter that keeps its promises passes", () => {
  for (const { name, run } of cases())
    it(name, async () => {
      expect(await run()).toBeUndefined()
    })
})

describe("the cases catch a bot adapter that", () => {
  it.each<[keyof Faults, string[]]>([
    ["trusts200", ["a write refused with success: false in a 200", "a delete that stops part way"]],
    [
      "brokenIsFailure",
      ["with half an answer", "with a 500 in JSON", "with a gateway's 502", "with a 200 that is not"],
    ],
    ["cancelIsCancelled", ["after the owner stopped the command"]],
    ["repeatsWrites", ["a write refused with a 403", "with nothing, the connection lost"]],
    ["acceptsNoMessage", ["a send answered without its message"]],
    ["forgetsFile", ["a sent message comes back"]],
    ["sendsFilesApart", ["a send makes one message"]],
    ["dropsButtons", ["every option of a send", "every option of an edit"]],
    ["silentOnPartialDelete", ["a delete that stops part way"]],
    ["deletesAnyWebhook", ["deleting a webhook that is not set"]],
    ["keepsEmpty", ["no incoming message is kept empty"]],
  ])("%s", async (fault, expected) => {
    const failed = await failing({ [fault]: true })
    for (const part of expected) expect(failed.join("\n")).toContain(part)
  })

  it("names every write that breaks a promise, not only the first", async () => {
    const refused = cases({ trusts200: true }).find(({ name }) => name.includes("success: false in a 200"))
    await expect(refused?.run()).rejects.toThrow(/edit reported success\ndelete reported success/)
  })
})

it("skips what the adapter has not", async () => {
  const only = cases(
    {},
    { connect: () => ({ me: async () => ({ id: "1", name: null, username: null }), close: async () => {} }) },
  )
  const skipped = (await Promise.all(only.map(({ run }) => run()))).filter(Boolean)
  expect(skipped).toHaveLength(7)
})
