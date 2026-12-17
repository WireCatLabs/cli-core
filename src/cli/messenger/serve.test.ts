import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { captureStreams } from "@wirecat/cli-base"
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

import { run } from "../program.js"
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
  ) => {
    rememberAccount(app, "default", "500", env)
    const sent: { chatId: string; text: string }[] = []
    const now = new Date(Date.now() + 1000).toISOString()
    const connect = async () =>
      ({
        self: () => "500",
        close: async () => {},
        resolve: async (id: string) => ({ id, title: "Test", kind: "dialog" }),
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
          if (handled === 2) stop.abort()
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
