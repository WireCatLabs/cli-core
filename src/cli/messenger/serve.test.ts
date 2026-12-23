import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CliError, captureStreams } from "@wirecat/cli-base"
import { logRecordSchema } from "@wirecat/cli-base/standards"
import { expectRegisteredEvents } from "@wirecat/cli-base/testing"
import * as v from "valibot"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { MessageEvent, MessageHit } from "../../domain/models.js"
import { ENTITIES } from "../../entities/index.js"
import type { MessengerAdapter } from "../../ports/messenger.js"
import { defaultRule } from "../../replies/rules.js"
import { NOT_ALLOWED } from "../../replies/serve.js"
import { CORE_LOG_EVENTS } from "../../runs/log-events.js"
import { SendJournal, sendsPathFor } from "../../sends/journal.js"
import { SPEAKS } from "../../store/compatibility.js"
import { openSqlite, openStore } from "../../store/store.js"

import { type RunOptions, run } from "../program.js"
import { settingsFor } from "../settings.js"
import { rememberAccount } from "./accounts.js"
import type { ConnectOptions, Messenger } from "./context.js"
import { serveCommand } from "./serve-command.js"

const app = { command: "chat", appName: "chat-cli", envPrefix: "CHAT", description: "A test", version: "1.0.0" }
const hit: MessageHit = {
  id: "1",
  chatId: "7",
  chatTitle: "Book club",
  senderId: "9",
  senderName: "Olga",
  timestamp: "2026-09-27T10:00:00.000Z",
  editedAt: null,
  text: "hello",
  outgoing: false,
  attachments: [],
  replyTo: null,
  forwardedFrom: null,
  reactions: null,
}

const setup = () => {
  const root = mkdtempSync(join(tmpdir(), "serve-"))
  return {
    root,
    env: { CHAT_PROFILE: "default", CHAT_STATE_DIR: join(root, "state"), MESSAGING_STORE: join(root, "m.db") },
  }
}

const seen: { lock?: { pid: number; version?: string; listeningAt?: string } } = {}

const call = async (
  argv: string[],
  env: NodeJS.ProcessEnv,
  asked: ConnectOptions[] = [],
  signal?: AbortSignal,
  outdated?: { everyMs?: number; packageRoot?: string },
  options: Partial<RunOptions> = {},
) => {
  const connect = async (_: unknown, __: unknown, options?: ConnectOptions) => {
    asked.push(options ?? {})
    return {
      self: () => "500",
      close: async () => {},
      watch: async (onEvent: (event: MessageEvent) => void, stop: AbortSignal, onReady?: () => void) => {
        onReady?.()
        seen.lock = JSON.parse(readFileSync(join(env.CHAT_STATE_DIR ?? "", "serve", "default.lock"), "utf8"))
        onEvent({ event: "message", message: hit })
        onEvent({ event: "delete", chatId: null, chatTitle: null, messageId: "1" })
        await new Promise((resolve) => stop.addEventListener("abort", resolve, { once: true }))
      },
    } as unknown as MessengerAdapter
  }
  const messenger: Messenger = {
    app,
    provider: "chat",
    resolveSettings: settingsFor(app).resolveSettings,
    connect,
    chatArgument: "a chat",
  }
  const streams = captureStreams()
  const code = await run(
    argv,
    { app, commands: () => [serveCommand(messenger)] },
    {
      streams,
      tty: false,
      env,
      ...(signal ? { signal } : {}),
      ...(outdated ? { outdated } : {}),
      ...options,
    },
  )
  const answer = streams.stdout[0] ? JSON.parse(streams.stdout[0]).item : undefined
  if (answer) v.parse(ENTITIES.serve_summary, answer)
  return { code, answer, stderr: streams.stderr }
}

const eventsIn = async (path: string) => {
  const store = await openStore({ path })
  try {
    return (await store.systemEvents.list()).items.map(({ type, tool, profile, data }) => ({
      type,
      tool,
      profile,
      data,
    }))
  } finally {
    await store.close()
  }
}

const lockOf = (root: string) => join(root, "state", "serve", "default.lock")
const holdLock = (root: string, pid: number) => {
  mkdirSync(join(root, "state", "serve"), { recursive: true })
  writeFileSync(lockOf(root), JSON.stringify({ pid, startedAt: "2026-09-27T09:00:00.000Z" }))
}

describe("serve", () => {
  it("**listens with catch-up, keeps what arrives, and leaves no lock behind**", async () => {
    const { root, env } = setup()
    await (await openStore({ path: env.MESSAGING_STORE })).close()
    const asked: ConnectOptions[] = []
    const stop = new AbortController()
    setTimeout(() => stop.abort(), 20)

    const { code, answer } = await call(["serve", "--json"], env, asked, stop.signal)

    expect(code).toBe(0)
    expect(asked).toEqual([{ listen: true, catchUp: true, events: expect.any(Function), stored: expect.any(Object) }])
    expect(answer).toMatchObject({ profile: "default", kept: { message: 1, delete: 1 } })
    expect(seen.lock).toMatchObject({ pid: process.pid, version: "1.0.0", listeningAt: expect.any(String) })
    expect(existsSync(lockOf(root))).toBe(false)
    expect(await eventsIn(env.MESSAGING_STORE)).toEqual([
      { type: "server.started", tool: "chat", profile: "default", data: { version: "1.0.0" } },
      { type: "server.stopped", tool: "chat", profile: "default", data: { version: "1.0.0", ms: expect.any(Number) } },
    ])
  })

  it("**leaves when the store was last current**, for a messenger with no sync to time", async () => {
    const { root, env } = setup()
    const stop = new AbortController()
    setTimeout(() => stop.abort(), 20)
    const before = Date.now()

    await call(["serve", "--json"], env, [], stop.signal)

    const { at } = JSON.parse(readFileSync(join(root, "state", "serve", "default.current"), "utf8"))
    expect(Date.parse(at)).toBeGreaterThanOrEqual(before)
  })

  it("writes each diagnostic off a terminal as a log record", async () => {
    const { env } = setup()
    const stop = new AbortController()
    setTimeout(() => stop.abort(), 20)

    const { stderr } = await call(["serve", "--json"], env, [], stop.signal)

    const records = stderr.map((line) => v.parse(logRecordSchema, JSON.parse(line)))
    expect(records).toContainEqual(
      expect.objectContaining({
        severity: "info",
        body: "serve.note",
        attributes: { event: "serve.note", code: "listening" },
      }),
    )
    expectRegisteredEvents(stderr, CORE_LOG_EVENTS)
    expect(stderr.join("\n")).not.toContain("listening for profile")
    expect(records[0]?.resource).toEqual({ service: app.command, version: app.version })
  })

  it("refuses while another serve of the profile is alive, and says which", async () => {
    const { root, env } = setup()
    holdLock(root, process.ppid)

    const { code, stderr } = await call(["serve"], env)
    expect(code).toBe(2)
    expect(stderr.join("\n")).toContain(`PID ${process.ppid}`)
  })

  it("takes over a lock whose process is gone", async () => {
    const { root, env } = setup()
    holdLock(root, 2 ** 22 + 12345)

    const stop = new AbortController()
    setTimeout(() => stop.abort(), 20)
    expect((await call(["serve", "--json"], env, [], stop.signal)).code).toBe(0)
  })
})

describe("serve with reply rules", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  const rulesFor = (env: NodeJS.ProcessEnv, permissions?: object) => {
    const config = env.CHAT_CONFIG_DIR ?? ""
    mkdirSync(config, { recursive: true })
    const rule = {
      ...defaultRule("away"),
      on: true,
      reply: { template: "Back soon.", model: "fill-only", asReply: false },
    }
    writeFileSync(
      join(config, "default.replies.json"),
      JSON.stringify({ audience: { reply: "listed", allow: { people: ["77"] } }, rules: [rule] }),
    )
    if (permissions)
      writeFileSync(join(config, "config.json"), JSON.stringify({ profiles: { default: { permissions } } }))
  }

  const serving = async (
    env: NodeJS.ProcessEnv,
    own: Partial<Messenger> = {},
    whileListening = () => {},
    profile: string[] = [],
    resolve = async (id: string): Promise<unknown> => ({ id, title: "Test", kind: "dialog" }),
    more: string[] = [],
  ) => {
    rememberAccount(app, "default", "500", env)
    const sent: { chatId: string; text: string }[] = []
    const now = new Date(Date.now() + 1000).toISOString()
    const connect = async () =>
      ({
        self: () => "500",
        close: async () => {},
        resolve,
        send: async (chatId: string, text: string, options: { sendId: string }) => {
          if (chatId !== "77") throw new Error("a rule wrote to someone who is not a test account")
          sent.push({ chatId, text })
          return { message: { ...hit, id: "99", chatId, text, outgoing: true }, sendId: options.sendId }
        },
        watch: async (onEvent: (event: MessageEvent) => void, stop: AbortSignal, onReady?: () => void) => {
          onReady?.()
          whileListening()
          onEvent({ event: "message", message: { ...hit, id: "1", chatId: "9", senderId: "9", timestamp: now } })
          onEvent({ event: "message", message: { ...hit, id: "2", chatId: "77", senderId: "77", timestamp: now } })
          for (const id of more)
            onEvent({ event: "message", message: { ...hit, id, chatId: "77", senderId: "77", timestamp: now } })
          await new Promise((resolve) => stop.addEventListener("abort", resolve, { once: true }))
        },
      }) as unknown as MessengerAdapter
    const messenger: Messenger = {
      app,
      provider: "chat",
      resolveSettings: settingsFor(app).resolveSettings,
      connect,
      chatArgument: "a chat",
      ...own,
    }
    const stop = new AbortController()
    let handled = 0
    const streams = captureStreams()
    const code = await run(
      [...profile, "serve", "--json"],
      { app, commands: () => [serveCommand(messenger)] },
      {
        streams,
        tty: false,
        env,
        signal: stop.signal,
        // Both pushed messages went through the reply and task rules: whatever was going to be sent, was.
        handled: () => {
          handled += 1
          if (handled === 2 + more.length) stop.abort()
        },
      },
    )
    const answer = JSON.parse(streams.stdout[0] ?? "{}").item
    if (code === 0) v.parse(ENTITIES.serve_summary, answer)
    return { code, sent, answer, stderr: streams.stderr }
  }

  it("**answers only the allowed person, and the send journal names the rule**", async () => {
    const { root, env } = setup()
    const withConfig = { ...env, CHAT_CONFIG_DIR: join(root, "config") }
    rulesFor(withConfig, { "replies.send": "allow" })

    const { sent, answer } = await serving(withConfig)

    expect(sent).toEqual([{ chatId: "77", text: "Back soon." }])
    expect(answer.replies).toEqual({ sent: { away: 1 }, skipped: { "not on the allow list": 1 } })
    const [entry] = new SendJournal(sendsPathFor(app, "default", withConfig))
      .entries()
      .filter((one) => one.outcome === "sent")
    expect(entry).toMatchObject({ chatId: "77", origin: "rule:away" })
  })

  it("**asks for a chat again after a lookup that failed**, and answers the next message there", async () => {
    const { root, env } = setup()
    const withConfig = { ...env, CHAT_CONFIG_DIR: join(root, "config") }
    rulesFor(withConfig, { "replies.send": "allow" })
    const asked: string[] = []
    const resolve = async (id: string) => {
      asked.push(id)
      if (asked.length === 1) throw new CliError("network_error", "the connection dropped")
      return { id, title: "Test", kind: "dialog" }
    }

    const { sent, stderr } = await serving(withConfig, {}, undefined, [], resolve, ["3", "4"])

    expect(sent.length).toBeGreaterThan(0)
    expect(stderr.join("\n")).toContain(`"code":"reply_rule_failed","error_code":"network_error"`)
  })

  it("**runs no rule where the messenger sends no automatic replies**, even with replies.send allow", async () => {
    const { root, env } = setup()
    const withConfig = { ...env, CHAT_CONFIG_DIR: join(root, "config") }
    rulesFor(withConfig, { "replies.send": "allow" })

    const { sent, answer } = await serving(withConfig, { autoReplies: false })

    expect(sent).toEqual([])
    expect(answer.replies).toBeUndefined()
    expect(answer.kept).toMatchObject({ message: 2 })
  })

  it("logs the audience, template and send-journal warnings by code, never an id, a name or the error", async () => {
    const append = SendJournal.prototype.append
    vi.spyOn(SendJournal.prototype, "append").mockImplementation(function (this: SendJournal, entry) {
      if (entry.outcome === "sent") throw new Error("MARKER-Fake Book Club")
      return append.call(this, entry)
    })
    const { root, env } = setup()
    const withConfig = { ...env, CHAT_CONFIG_DIR: join(root, "config") }
    rulesFor(withConfig, { "replies.send": "allow" })
    const rules = join(withConfig.CHAT_CONFIG_DIR, "default.replies.json")
    const file = JSON.parse(readFileSync(rules, "utf8"))
    file.audience = { reply: "listed", allow: { people: ["77", "10000000001"] }, deny: { people: ["10000000001"] } }
    file.rules[0].reply.template = "Back soon, {firstName}."
    writeFileSync(rules, JSON.stringify(file))

    const { sent, stderr } = await serving(withConfig)

    expect(sent).toEqual([{ chatId: "77", text: "Back soon, Olga." }])
    const records = stderr.map((line) => JSON.parse(line).attributes)
    for (const expected of [
      { event: "serve.warning", code: "audience_person_on_both_lists", operation: "replies.audience" },
      { event: "serve.warning", code: "reply_legacy_placeholders", operation: "replies.render" },
      { event: "serve.warning", code: "send_not_journaled", operation: "sends.journal" },
    ])
      expect(records).toContainEqual(expected)
    expect(stderr.join("\n")).not.toMatch(/MARKER|10000000001|Olga|Back soon|both lists/)
  })

  it("sends nothing while replies.send is not allow", async () => {
    const { root, env } = setup()
    const withConfig = { ...env, CHAT_CONFIG_DIR: join(root, "config") }
    rulesFor(withConfig, { "replies.send": "deny" })

    const { sent, answer } = await serving(withConfig)

    expect(sent).toEqual([])
    expect(answer.replies.skipped).toMatchObject({ [NOT_ALLOWED]: 1 })
  })

  it("stops replying when replies.send is denied while it runs, with no restart", async () => {
    const { root, env } = setup()
    const withConfig = { ...env, CHAT_CONFIG_DIR: join(root, "config") }
    rulesFor(withConfig, { "replies.send": "allow" })

    const { sent, answer } = await serving(withConfig, {}, () => rulesFor(withConfig, { "replies.send": "deny" }))

    expect(sent).toEqual([])
    expect(answer.replies.skipped).toMatchObject({ [NOT_ALLOWED]: 1 })
  })

  // serve only listens and keeps what arrives on this computer; what it would send is judged as `replies.send`.
  describe("with WireCat writes off (owner, 2026-12-17)", () => {
    const writesOff = (env: NodeJS.ProcessEnv, setup: object, permissions: object) => {
      rulesFor(env, permissions)
      const shared = env.WIRECAT_CONFIG_DIR ?? ""
      mkdirSync(shared, { recursive: true })
      writeFileSync(join(shared, "config.json"), JSON.stringify({ setup }))
    }

    for (const [name, switches] of [
      ["for every tool", { permissions: "readonly" }],
      ["for this tool", { writes_off: ["chat"] }],
    ] as const)
      it(`**starts and keeps what arrives, and sends no reply**, ${name}`, async () => {
        const { root, env } = setup()
        const withConfig = { ...env, CHAT_CONFIG_DIR: join(root, "config"), WIRECAT_CONFIG_DIR: join(root, "shared") }
        writesOff(withConfig, switches, { "replies.send": "allow" })

        const { code, sent, answer, stderr } = await serving(withConfig, {}, () => {}, ["default"])

        expect(stderr.join("\n")).not.toMatch(/permission/)
        expect(code).toBe(0)
        expect(answer.kept).toMatchObject({ message: 2 })
        expect(sent).toEqual([])
        expect(answer.replies.skipped).toMatchObject({ [NOT_ALLOWED]: 1 })
      })

    it("starts where the profile's own level for messages is readonly", async () => {
      const { root, env } = setup()
      const withConfig = { ...env, CHAT_CONFIG_DIR: join(root, "config"), WIRECAT_CONFIG_DIR: join(root, "shared") }
      writesOff(withConfig, {}, { messages: "readonly" })

      const { code, answer, stderr } = await serving(withConfig, {}, () => {}, ["default"])

      expect(stderr.join("\n")).not.toMatch(/permission/)
      expect(code).toBe(0)
      expect(answer.kept).toMatchObject({ message: 2 })
    })

    it("still refuses serve where the profile denies messages", async () => {
      const { root, env } = setup()
      const withConfig = { ...env, CHAT_CONFIG_DIR: join(root, "config"), WIRECAT_CONFIG_DIR: join(root, "shared") }
      writesOff(withConfig, { permissions: "readonly" }, { messages: "deny" })

      const { code, stderr } = await serving(withConfig, {}, () => {}, ["default"])

      expect(code).toBe(5)
      expect(JSON.parse(stderr.at(-1) ?? "{}").error).toMatchObject({
        code: "permission_error",
        details: { permission: "messages" },
      })
    })
  })

  it("**sends an enabled rule's reply at the built-in level** (owner, 2026-11-14)", async () => {
    const { root, env } = setup()
    const withConfig = { ...env, CHAT_CONFIG_DIR: join(root, "config") }
    rulesFor(withConfig)

    const { sent } = await serving(withConfig)

    expect(sent).toEqual([{ chatId: "77", text: "Back soon." }])
  })
})

describe("serve's catch-up on start", () => {
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()

  it("**reads back what a chat received while nothing listened, even after a live message there**", async () => {
    const { env } = setup()
    const held = { ...hit, id: "1", timestamp: minutesAgo(60) }
    const live = { ...hit, id: "4", timestamp: new Date(Date.now() + 1000).toISOString() }
    const history = [live, ...[3, 2, 1].map((id) => ({ ...hit, id: String(id), timestamp: minutesAgo(80 - id * 20) }))]
    const asked: { limit: number; before?: string }[] = []
    const adapter = {
      self: () => "500",
      close: async () => {},
      chats: async () => ({
        items: [
          {
            id: "7",
            title: "Book club",
            kind: "group",
            unreadCount: 0,
            lastMessageAt: history[0]?.timestamp,
            participantsCount: 3,
          },
        ],
        hasMore: false,
      }),
      history: async (_chat: string, window: { limit: number; before?: string }) => {
        asked.push(window)
        return { items: window.before === undefined ? history : [], hasMore: false }
      },
      watch: async (onEvent: (event: MessageEvent) => void, stop: AbortSignal, onReady?: () => void) => {
        onReady?.()
        onEvent({ event: "message", message: held })
        onEvent({ event: "message", message: live })
        await new Promise((resolve) => stop.addEventListener("abort", resolve, { once: true }))
      },
    } as unknown as MessengerAdapter
    const messenger: Messenger = {
      app,
      provider: "chat",
      resolveSettings: settingsFor(app).resolveSettings,
      connect: async () => adapter,
      chatArgument: "a chat",
    }
    const stop = new AbortController()
    setTimeout(() => stop.abort(), 400)
    const streams = captureStreams()

    await run(
      ["serve", "--json"],
      { app, commands: () => [serveCommand(messenger)] },
      { streams, tty: false, env, signal: stop.signal, startSyncDelayMs: 100 },
    )

    const answer = JSON.parse(streams.stdout[0] ?? "{}").item
    v.parse(ENTITIES.serve_summary, answer)
    expect(asked[0]).toMatchObject({ limit: expect.any(Number) })
    expect(answer.caught_up).toMatchObject({ chats: 1, failed: 0, stopped: false })
    expect(answer.caught_up.fetched).toBeGreaterThanOrEqual(2)
    expect((await eventsIn(env.MESSAGING_STORE)).filter((event) => event.type.startsWith("sync."))).toEqual([
      { type: "sync.started", tool: "chat", profile: "default", data: { what: "serve-catch-up" } },
      {
        type: "sync.finished",
        tool: "chat",
        profile: "default",
        data: {
          what: "serve-catch-up",
          chats: 1,
          failed: 0,
          fetched: answer.caught_up.fetched,
          ms: expect.any(Number),
        },
      },
    ])
  })
})

describe("serve's catch-up over a gap a later message hides", () => {
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()
  const message = (id: number, minutes: number, chatId = "7"): MessageHit => ({
    ...hit,
    id: String(id),
    chatId,
    timestamp: minutesAgo(minutes),
  })
  const account = { provider: "chat", account: "500" }
  type Held = { chat: string; messages: MessageHit[]; read?: [number, number] }

  const caughtUp = async (
    server: Record<string, MessageHit[]>,
    held: Held[],
    pushed: MessageHit[] = [],
    listensMs = 600,
    failsAfterFirstPage = false,
  ) => {
    const { env } = setup()
    const before = await openStore({ path: env.MESSAGING_STORE })
    for (const { chat, messages, read } of held) {
      await before.messages.saveMessages(account, chat, messages, { via: "update" })
      if (read) await before.sync.markRange(account, chat, ...read)
    }
    await before.close()
    const asked: string[] = []
    const adapter = {
      self: () => "500",
      close: async () => {},
      chats: async () => ({
        items: Object.entries(server).map(([id, [newest]]) => ({
          id,
          title: id,
          kind: "group",
          unreadCount: 0,
          lastMessageAt: newest?.timestamp ?? null,
          participantsCount: 3,
        })),
        hasMore: false,
      }),
      history: async (chat: string, window: { limit: number; before?: string }) => {
        asked.push(chat)
        if (failsAfterFirstPage && window.before !== undefined) throw new CliError("invalid_response", "broken page")
        const older = (server[chat] ?? []).filter(({ id }) => Number(id) < Number(window.before ?? Infinity))
        const limit = failsAfterFirstPage ? 1 : window.limit
        return { items: older.slice(0, limit), hasMore: older.length > limit }
      },
      watch: async (onEvent: (event: MessageEvent) => void, stop: AbortSignal, onReady?: () => void) => {
        onReady?.()
        for (const one of pushed) onEvent({ event: "message", message: one })
        await new Promise((resolve) => stop.addEventListener("abort", resolve, { once: true }))
      },
    } as unknown as MessengerAdapter
    const messenger: Messenger = {
      app,
      provider: "chat",
      resolveSettings: settingsFor(app).resolveSettings,
      connect: async () => adapter,
      chatArgument: "a chat",
    }
    const stop = new AbortController()
    setTimeout(() => stop.abort(), listensMs)
    const streams = captureStreams()
    const code = await run(
      ["serve", "--json"],
      { app, commands: () => [serveCommand(messenger)] },
      { streams, tty: false, env, signal: stop.signal, startSyncDelayMs: 100 },
    )
    expect(code).toBe(0)
    const after = await openStore({ path: env.MESSAGING_STORE })
    try {
      const ids = async (chat: string) =>
        (await after.messages.messages(account, chat, { limit: 100 })).items.map(({ id }) => Number(id)).sort()
      return {
        asked,
        caughtUp: JSON.parse(streams.stdout[0] ?? "{}").item.caught_up,
        held: Object.fromEntries(await Promise.all(Object.keys(server).map(async (c) => [c, await ids(c)]))),
      }
    } finally {
      await after.close()
    }
  }
  const old = message(1, 8 * 24 * 60)
  const night = [message(4, 200), message(3, 400), message(2, 600), old]

  it("**reads the night a `watch` run before it hides** (BUG-3038)", async () => {
    const { held, caughtUp: summary } = await caughtUp({ "7": [message(5, 30), ...night] }, [
      { chat: "7", messages: [old, message(5, 30)], read: [1, 1] },
    ])

    expect(held["7"]).toEqual([1, 2, 3, 4, 5])
    expect(summary).toEqual({ chats: 1, fetched: expect.any(Number), failed: 0, stopped: false })
  })

  it("reads a message whose save failed before a later one was saved", async () => {
    const { held } = await caughtUp({ "7": night }, [
      { chat: "7", messages: [old, message(2, 600), message(4, 200)], read: [1, 2] },
    ])

    expect(held["7"]).toEqual([1, 2, 3, 4])
  })

  it("reads the gap under the recent messages the provider's own catch-up pushes", async () => {
    const { held } = await caughtUp({ "7": night }, [{ chat: "7", messages: [old], read: [1, 1] }], [message(4, 200)])

    expect(held["7"]).toEqual([1, 2, 3, 4])
  })

  it("reads a chat never held although another chat holds something newer", async () => {
    const other = [message(12, 300, "8"), message(11, 500, "8")]
    const { held, caughtUp: summary } = await caughtUp({ "7": [message(5, 30)], "8": other }, [
      { chat: "7", messages: [message(5, 30)] },
    ])

    expect(held["8"]).toEqual([11, 12])
    expect(summary).not.toHaveProperty("cut")
  })

  it("goes on with a gap an earlier pass left between two stretches it read", async () => {
    const { asked, held } = await caughtUp({ "7": night }, [
      { chat: "7", messages: [old, message(4, 200)], read: [1, 1] },
      { chat: "7", messages: [], read: [4, 4] },
    ])

    expect(held["7"]).toEqual([1, 2, 3, 4])
    expect(asked).toEqual(["7"])
  })

  it("**counts a chat that received more than a start reads back**, and none that ends at the window", async () => {
    const many = Array.from({ length: 520 }, (_, index) => message(521 - index, 10 + index))
    const cut = await caughtUp({ "7": [...many, old] }, [{ chat: "7", messages: [old], read: [1, 1] }], [], 8000)
    expect(cut.caughtUp).toEqual({ chats: 1, fetched: 500, failed: 0, stopped: false, cut: 1 })

    const beyond = Array.from({ length: 200 }, (_, index) => message(200 - index, 60 + index * 120))
    const windowed = await caughtUp(
      { "7": beyond, "8": [message(5, 30, "8")] },
      [{ chat: "8", messages: [message(5, 30, "8")] }],
      [],
      4000,
    )
    expect(windowed.caughtUp).toMatchObject({ failed: 0, stopped: false })
    expect(windowed.caughtUp).not.toHaveProperty("cut")
    expect(windowed.asked).toContain("7")
  })

  it("**a chat whose second page fails is not caught up**, and keeps what the first one brought", async () => {
    const { held, caughtUp: summary } = await caughtUp(
      { "7": night },
      [{ chat: "7", messages: [old], read: [1, 1] }],
      [],
      4000,
      true,
    )

    expect(summary).toEqual({ chats: 0, fetched: 1, failed: 1, stopped: false })
    expect(held["7"]).toEqual([1, 4])
  })

  it("asks nothing of a chat read to its newest message", async () => {
    const { asked } = await caughtUp({ "7": night }, [{ chat: "7", messages: night, read: [1, 4] }])

    expect(asked).toEqual([])
  })
})

describe("serve on an outdated build (BUG-643)", () => {
  it("**exits 3 once another build moves the store past what it may write**", async () => {
    const { env } = setup()
    const path = env.MESSAGING_STORE
    ;(await openStore({ path })).close()
    const fail = new AbortController()
    const failsafe = setTimeout(() => fail.abort(), 5000)
    setTimeout(async () => {
      const { database } = await openSqlite(path)
      database
        .prepare("INSERT INTO schema_migrations (version, min_compatible, applied_at) VALUES (?, ?, ?)")
        .run(SPEAKS + 1, SPEAKS + 1, Date.now())
      database.close()
    }, 30)

    const { code, answer, stderr } = await call(["serve", "--json"], env, [], fail.signal, { everyMs: 20 })
    clearTimeout(failsafe)

    expect(fail.signal.aborted).toBe(false)
    expect(code).toBe(3)
    expect(answer).toBeUndefined()
    expect(stderr.join("\n")).toContain(`speaks ${SPEAKS} and can no longer write it`)
  })

  const installedOver = async (more: NodeJS.ProcessEnv, options: Partial<RunOptions> = {}) => {
    const { root, env } = setup()
    const packageRoot = join(root, "package")
    mkdirSync(packageRoot)
    writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ version: "1.0.0" }))
    setTimeout(() => writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ version: "1.1.0" })), 30)
    const started: { argv: string[]; env: NodeJS.ProcessEnv; log: string; locked: boolean }[] = []
    const system = {
      spawn: (argv: string[], given: NodeJS.ProcessEnv, log: string) => {
        started.push({ argv, env: given, log, locked: existsSync(lockOf(root)) })
        return 4242
      },
    }
    const ran = await call(
      ["serve"],
      { ...env, ...more },
      [],
      AbortSignal.timeout(5000),
      { everyMs: 20, packageRoot },
      {
        system,
        ...options,
      },
    )
    return { root, started, ...ran }
  }

  it("**starts the new version itself when `server start` put it in the background**, with its lock given up", async () => {
    const { root, started, code, stderr } = await installedOver({ CHAT_SERVER: "default" })

    expect(code).toBe(3)
    expect(stderr.join("\n")).toContain("so it starts again on 1.1.0")
    expect(started).toEqual([
      {
        argv: ["serve"],
        env: expect.objectContaining({ CHAT_SERVER: "default", CHAT_PROFILE: "default" }),
        log: join(root, "state", "serve", "default.log"),
        locked: false,
      },
    ])
  })

  it("leaves the restart to the unit that runs it, and promises none at a terminal", async () => {
    const unit = await installedOver({})
    expect(unit.started).toEqual([])
    expect(unit.stderr.join("\n")).toContain("so it starts again on 1.1.0")

    const byHand = await installedOver({}, { tty: true })
    expect(byHand.started).toEqual([])
    expect(byHand.stderr.join("\n")).toContain("start it again to run 1.1.0")
  })

  it("exits 3 once a newer version is installed over the package it runs from", async () => {
    const { root, env } = setup()
    const packageRoot = join(root, "package")
    mkdirSync(packageRoot)
    writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ version: "1.0.0" }))
    setTimeout(() => writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ version: "1.1.0" })), 30)
    const fail = new AbortController()
    const failsafe = setTimeout(() => fail.abort(), 5000)

    const { code, stderr } = await call(["serve", "--json"], env, [], fail.signal, { everyMs: 20, packageRoot })
    clearTimeout(failsafe)

    expect(code).toBe(3)
    expect(stderr.join("\n")).toContain("chat 1.1.0 is installed and this serve runs 1.0.0")
  })

  it("keeps running on a store a newer build may still share with it", async () => {
    const { env } = setup()
    const path = env.MESSAGING_STORE
    ;(await openStore({ path })).close()
    const { database } = await openSqlite(path)
    database
      .prepare("INSERT INTO schema_migrations (version, min_compatible, applied_at) VALUES (?, ?, ?)")
      .run(SPEAKS + 1, SPEAKS, Date.now())
    database.close()
    const stop = new AbortController()
    setTimeout(() => stop.abort(), 120)

    expect((await call(["serve", "--json"], env, [], stop.signal, { everyMs: 20 })).code).toBe(0)
  })
})
