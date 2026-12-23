import assert from "node:assert/strict"
import { type CliError, isCliError } from "@wirecat/cli-base"
import type { FetchLike } from "@wirecat/cli-base/http"
import type { BotAdapter, BotChatRef, BotEvent, BotSendOptions } from "../cli/bot/port.js"
import type { AdminRight, Id } from "../domain/models.js"

/** One request as the adapter sent it, its body as text: a form is one `name=value` line a field. */
export interface BotRequest {
  method: string
  url: URL
  body: string
}

export interface BotAdapterCase {
  name: string
  /** Throws an `AssertionError` on a broken promise; `skipped` names what the adapter or the options lack. */
  run(): Promise<undefined | { skipped: string }>
}

export interface BotAdapterOptions {
  /** The CLI's real adapter over its real transport, with `fetch` for every request it makes and `signal` as its stop. */
  connect(at: { fetch: FetchLike; signal: AbortSignal }): BotAdapter | Promise<BotAdapter>
  /** The service when all goes well. It holds `chat`, every `message(n)` in it, and `webhook` as the address set. */
  answer(request: BotRequest): Response | Promise<Response>
  /** Whether the request changes something. A read, a file's upload and asking where to upload do not: nobody sees them. */
  writes(request: BotRequest): boolean
  /** Each form in which the service refuses a write, by a name for it: `{ "a 403": …, "ok: false in a 200": … }`. */
  refusals: Record<string, () => Response>
  /**
   * This service's own ways to accept a send and not name the message, beside an empty body and `{}`, by a name for each:
   * `{ "ok: true alone": … }`.
   */
  unnamed?: Record<string, () => Response>
  chat: BotChatRef
  person: Id
  /** The id of the `n`th message in `chat`, from 1. */
  message(n: number): Id
  /** The address the service holds as the bot's webhook. */
  webhook: string
  /** An admin right this messenger's bot can give; `pin` when unset. */
  right?: AdminRight
  /** How many messages one request deletes; 1 when unset. */
  deletedAtOnce?: number
  /** What the adapter makes of one incoming message of every kind the service documents, those it cannot show included. */
  received?: (adapter: BotAdapter) => BotEvent[] | Promise<BotEvent[]>
}

type Known = Pick<BotAdapterOptions, "chat" | "person" | "message" | "webhook"> & { right: AdminRight }
type Write = (adapter: Required<BotAdapter>, known: Known) => Promise<unknown>

const READS = "changes nothing"

/** Every method of the port: a new one does not compile until it is here as a write, or with why it is not one. */
const METHODS: Record<keyof BotAdapter, Write | string> = {
  send: (bot, { chat }) => bot.send(chat, "hello", {}),
  edit: (bot, { chat, message }) => bot.edit(chat, message(1), "hello again", {}),
  delete: (bot, { chat, message }) => bot.delete(chat, [message(1)]),
  pin: (bot, { chat, message }) => bot.pin(chat, message(1), { notify: false }),
  unpin: (bot, { chat, message }) => bot.unpin(chat, message(1)),
  leave: (bot, { chat }) => bot.leave(chat),
  action: (bot, { chat }) => bot.action(chat, "typing"),
  addAdmin: (bot, { chat, person, right }) => bot.addAdmin(chat, person, [right], {}),
  removeAdmin: (bot, { chat, person }) => bot.removeAdmin(chat, person),
  removeMember: (bot, { chat, person }) => bot.removeMember(chat, person, { block: true }),
  setMenu: (bot) => bot.setMenu([{ name: "start", description: "Start" }]),
  answer: (bot) => bot.answer("press-1", { notification: "Done" }),
  setWebhook: (bot, { webhook }) => bot.setWebhook(webhook, { secret: "secret-1" }),
  deleteWebhook: (bot, { webhook }) => bot.deleteWebhook(webhook),
  api: "sends what the caller wrote, by the service's own method names",
  me: READS,
  close: READS,
  formatMarkdown: READS,
  history: READS,
  message: READS,
  historySince: READS,
  historyBefore: READS,
  chat: READS,
  admins: READS,
  menu: READS,
  webhooks: READS,
  updates: READS,
  webhookHandshake: READS,
  webhookAuthentic: READS,
  webhookEvents: READS,
  senders: READS,
}

const FILE = { kind: "file", name: "report.txt", source: { kind: "bytes", bytes: new Uint8Array([104, 105]) } } as const

/** One value of every option of a send: a new option does not compile until the cases can ask for it. */
const optionsOf = (message: (n: number) => Id): { [Name in keyof Required<BotSendOptions>]: BotSendOptions } => ({
  replyTo: { replyTo: message(1) },
  silent: { silent: true },
  markup: { markup: [{ type: "bold", from: 0, length: 5 }] },
  formatting: { formatting: [{ type: "bold", from: 0, length: 5 }] },
  html: { html: true },
  attachments: { attachments: [FILE] },
  buttons: { buttons: [[{ text: "Yes", data: "yes-1" }]] },
})
const EDITS = ["markup", "formatting", "html", "buttons"] as const satisfies readonly (keyof NonNullable<
  Parameters<Required<BotAdapter>["edit"]>[3]
>)[]

const cutOff = (): Response =>
  new Response(
    new ReadableStream({
      start: (stream) => stream.enqueue(new TextEncoder().encode('{"ok": tr')),
      pull: (stream) => stream.error(new TypeError("terminated")),
    }),
    { headers: { "content-type": "application/json" } },
  )

/** What may come back after the service has taken a write, without saying whether it carried it out. */
const BROKEN: Record<string, (stop: AbortController) => Response> = {
  "with nothing, the connection lost": () => {
    throw new TypeError("fetch failed")
  },
  "with half an answer": cutOff,
  "with a 500 in JSON": () => Response.json({ error: "internal" }, { status: 500 }),
  "with a gateway's 502 page": () => new Response("<html>Bad gateway</html>", { status: 502 }),
  "with a 200 that is not JSON": () => new Response("<html>Welcome</html>"),
  "after the owner stopped the command": (stop) => {
    stop.abort(new DOMException("stopped", "AbortError"))
    throw stop.signal.reason
  },
}

const textOf = async (body: RequestInit["body"]): Promise<string> => {
  if (!(body instanceof FormData)) return body === undefined || body === null ? "" : await new Response(body).text()
  const lines: string[] = []
  for (const [name, value] of body) lines.push(`${name}=${typeof value === "string" ? value : value.name}`)
  return lines.join("\n")
}

const requestOf = async (input: string | URL | Request, init: RequestInit = {}): Promise<BotRequest> =>
  input instanceof Request
    ? { method: input.method, url: new URL(input.url), body: await input.clone().text() }
    : { method: init.method ?? "GET", url: new URL(input), body: await textOf(init.body) }

/** Whether the request names the address, however its body or query escapes it. */
const names = ({ url, body }: BotRequest, address: string): boolean =>
  [...url.searchParams.values()].includes(address) || body.replaceAll("\\/", "/").includes(address)

/**
 * What every messenger's bot adapter promises about a write: a refusal is a failure whatever HTTP status it comes in, a
 * broken answer is `outcome_unknown` and nothing is sent twice, work that stopped part way says what was done, and an
 * option the messenger lacks is refused, never dropped. It drives the CLI's own adapter and transport, because each
 * reads its service's answers itself. Run it as `for (const one of botAdapterCases(…)) it(one.name, …)`, with
 * `skipped` handled as for `contractCases`.
 *
 * @experimental
 */
export const botAdapterCases = (options: BotAdapterOptions): BotAdapterCase[] => {
  const { chat, person, message, webhook, right = "pin", deletedAtOnce = 1, refusals, received } = options
  const known: Known = { chat, person, message, webhook, right }

  /** A fresh adapter whose `n`th write, from 1, gets `instead` as its answer. */
  const connected = async (instead?: (n: number, stop: AbortController) => Response | undefined) => {
    const stop = new AbortController()
    const written: BotRequest[] = []
    const fetch: FetchLike = async (input, init) => {
      const request = await requestOf(input, init)
      if (!options.writes(request)) return options.answer(request)
      written.push(request)
      return instead?.(written.length, stop) ?? options.answer(request)
    }
    return { adapter: await options.connect({ fetch, signal: stop.signal }), written }
  }

  const failureOf = async (work: Promise<unknown>, what: string): Promise<CliError> => {
    const outcome = await work.then(
      () => undefined,
      (error: unknown) => ({ error }),
    )
    assert.ok(outcome, `${what} reported success`)
    assert.ok(isCliError(outcome.error), `${what} failed with ${String(outcome.error)}, which is not a CliError`)
    return outcome.error
  }

  /** Runs `check` for each and names all that break the promise, not only the first. */
  const every = async <T>(all: readonly T[], check: (one: T) => Promise<void>): Promise<undefined> => {
    const broken: string[] = []
    for (const one of all)
      await check(one).catch((error: unknown) => broken.push(error instanceof Error ? error.message : String(error)))
    assert.equal(broken.length, 0, broken.join("\n"))
    return undefined
  }

  const everyWrite = async (check: (name: string, write: Write) => Promise<void>) => {
    const { adapter } = await connected()
    const writes = Object.entries(METHODS).flatMap(([name, write]): [string, Write][] =>
      typeof write === "string" || typeof adapter[name as keyof BotAdapter] !== "function" ? [] : [[name, write]],
    )
    return every(writes, ([name, write]) => check(name, write))
  }

  /** The options `call` neither passes on nor refuses, found by what each changes in the request. */
  const dropped = async (
    asked: Partial<Record<string, BotSendOptions>>,
    call: (adapter: BotAdapter, options: BotSendOptions) => Promise<unknown>,
  ) => {
    const sentWith = async (one: BotSendOptions) => {
      const { adapter, written } = await connected()
      const refused = await call(adapter, one).then(
        () => false,
        (error: unknown) => isCliError(error) && error.code === "validation_error",
      )
      return { refused, sent: written.map(({ method, url, body }) => `${method} ${url} ${body}`).join("\n") }
    }
    const plain = await sentWith({})
    assert.notEqual(plain.sent, "", "a plain text did not reach the service")
    const lost: string[] = []
    for (const [name, one] of Object.entries(asked)) {
      if (!one) continue
      const { refused, sent } = await sentWith(one)
      if (refused ? sent !== "" : sent === "" || sent === plain.sent) lost.push(name)
    }
    assert.deepEqual(lost, [], "options neither sent nor refused before the write")
  }

  return [
    {
      name: "every write the healthy service answers is done, in at least one request",
      run: () =>
        everyWrite(async (name, write) => {
          const { adapter, written } = await connected()
          await write(adapter as Required<BotAdapter>, known).catch((error: unknown) =>
            assert.fail(`${name} failed on a healthy answer: ${String(error)}`),
          )
          assert.ok(written.length > 0, `${name} made no request that \`writes\` calls a write`)
        }),
    },
    ...Object.entries(refusals).map(([form, refusal]) => ({
      name: `a write refused with ${form} fails, is sent once, and is no unknown outcome`,
      run: () =>
        everyWrite(async (name, write) => {
          const { adapter, written } = await connected(() => refusal())
          const error = await failureOf(write(adapter as Required<BotAdapter>, known), name)
          assert.notEqual(error.code, "outcome_unknown", `${name}: the service said it did not do it`)
          assert.equal(written.length, 1, `${name} was sent ${written.length} times`)
        }),
    })),
    ...Object.entries(BROKEN).map(([form, answer]) => ({
      name: `a write answered ${form} is an unknown outcome, sent once`,
      run: () =>
        everyWrite(async (name, write) => {
          const { adapter, written } = await connected((_, stop) => answer(stop))
          const error = await failureOf(write(adapter as Required<BotAdapter>, known), name)
          assert.equal(error.code, "outcome_unknown", `${name} failed as ${error.code}: ${error.message}`)
          assert.notEqual(error.details.retryable, true, `${name} may be repeated by its caller`)
          assert.equal(written.length, 1, `${name} was sent ${written.length} times`)
        }),
    })),
    {
      name: "a send answered without its message is an unknown outcome",
      run: async () => {
        if (!(await connected()).adapter.send) return { skipped: "the adapter has no send" }
        const answers = { "an empty body": () => new Response(""), "{}": () => Response.json({}), ...options.unnamed }
        return every(Object.entries(answers), async ([form, answer]) => {
          const { adapter } = await connected(answer)
          const what = `a send answered with ${form}`
          const error = await failureOf((adapter as Required<BotAdapter>).send(chat, "hello", {}), what)
          assert.equal(error.code, "outcome_unknown", `${what} failed as ${error.code}: ${error.message}`)
        })
      },
    },
    {
      name: "a sent message comes back as the bot's own, with its text and its file",
      run: async () => {
        const { adapter } = await connected()
        if (!adapter.send) return { skipped: "the adapter has no send" }
        const text = await adapter.send(chat, "hello", {})
        const { attachments } = await adapter.send(chat, "hello", { attachments: [FILE] })
        const facts = { id: Boolean(text.id), text: text.text, outgoing: text.outgoing, files: attachments.length }
        assert.deepEqual(facts, { id: true, text: "hello", outgoing: true, files: 1 })
        return undefined
      },
    },
    {
      name: "a send makes one message: two files go together or are refused before either",
      run: async () => {
        const { adapter, written } = await connected()
        if (!adapter.send) return { skipped: "the adapter has no send" }
        const refused = await adapter.send(chat, "hello", { attachments: [FILE, FILE] }).then(
          () => false,
          () => true,
        )
        assert.equal(written.length, refused ? 0 : 1, `two files made ${written.length} messages`)
        return undefined
      },
    },
    {
      name: "every option of a send reaches the service or is refused",
      run: async () => {
        if (!(await connected()).adapter.send) return { skipped: "the adapter has no send" }
        await dropped(optionsOf(message), (bot, one) => (bot as Required<BotAdapter>).send(chat, "hello", one))
        return undefined
      },
    },
    {
      name: "every option of an edit reaches the service or is refused",
      run: async () => {
        if (!(await connected()).adapter.edit) return { skipped: "the adapter has no edit" }
        const all = optionsOf(message)
        await dropped(Object.fromEntries(EDITS.map((name) => [name, all[name]])), (bot, one) =>
          (bot as Required<BotAdapter>).edit(chat, message(1), "hello", one),
        )
        return undefined
      },
    },
    {
      name: "a delete that stops part way names in `details.deleted` the messages that are gone",
      run: async () => {
        const ids = Array.from({ length: deletedAtOnce + 1 }, (_, at) => message(at + 1))
        const stops = { ...refusals, "a 502": () => new Response("<html>Bad gateway</html>", { status: 502 }) }
        if (!(await connected()).adapter.delete) return { skipped: "the adapter has no delete" }
        return every(Object.entries(stops), async ([form, stopped]) => {
          const { adapter, written } = await connected((n) => (n === 2 ? stopped() : undefined))
          const what = `a delete stopped by ${form}`
          const error = await failureOf((adapter as Required<BotAdapter>).delete(chat, ids), what)
          assert.equal(written.length, 2, `${what} did not go in the batches \`deletedAtOnce\` says`)
          assert.deepEqual(error.details.deleted, ids.slice(0, deletedAtOnce), `${what} said: ${error.message}`)
          assert.notEqual(error.details.sent, false, `${what} says nothing went, and the first batch did`)
        })
      },
    },
    {
      name: "deleting a webhook that is not set leaves the one that is",
      run: async () => {
        const { adapter, written } = await connected()
        if (!adapter.deleteWebhook) return { skipped: "the adapter has no deleteWebhook" }
        const other = "https://not-set.example/hook"
        const refused = await adapter.deleteWebhook(other).then(
          () => false,
          () => true,
        )
        if (refused) assert.equal(written.length, 0, "the delete was refused after the write")
        else assert.ok(written.length > 0, "nothing was deleted, and the adapter reported success")
        for (const request of written)
          assert.ok(names(request, other), `${request.method} ${request.url.pathname} does not say which address`)
        return undefined
      },
    },
    {
      name: "no incoming message is kept empty: it has text, a file or its kind",
      run: async () => {
        if (!received) return { skipped: "no `received` was given" }
        const events = await received((await connected()).adapter)
        assert.ok(events.length > 0, "`received` gave nothing")
        const empty = events.flatMap((event) => {
          if (event.event !== "message") return []
          const { id, text, attachments, providerMetadata } = event.message
          const says = text.trim() !== "" || attachments.length > 0 || Object.keys(providerMetadata ?? {}).length > 0
          return says ? [] : [id]
        })
        assert.deepEqual(empty, [], "messages kept with no text, no file and no kind")
        return undefined
      },
    },
  ]
}
