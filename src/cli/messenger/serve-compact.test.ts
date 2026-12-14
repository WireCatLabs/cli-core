import { mkdtempSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { captureStreams } from "@wirecat/cli-base"
import { describe, expect, it } from "vitest"
import type { MessageEvent, MessageHit } from "../../domain/models.js"
import type { MessengerAdapter } from "../../ports/messenger.js"
import { COMPACT_SETTING, compactMarkPath, readCompactMark } from "../../store/compact.js"
import { migrate } from "../../store/migrations.js"
import { openCache } from "../../store/open.js"
import { run } from "../program.js"
import { settingsFor } from "../settings.js"
import type { ConnectOptions, Messenger } from "./context.js"
import { serveCommand } from "./serve-command.js"
import { compactSchedule } from "./serve-compact.js"
import type { ServeNotice } from "./serve-notice.js"

const app = { command: "chat", appName: "chat-cli", envPrefix: "CHAT", description: "A test", version: "1.0.0" }
const WEEK = 7 * 24 * 60 * 60 * 1000
/** Local time, as the window is. */
const at = (day: number, hour: number) => new Date(2026, 11, day, hour, 30)

/** Two thirds of the messages deleted: the free pages are well over the 20% threshold. */
const fragmented = async (path: string) => {
  const database = await openCache(path)
  try {
    migrate(database)
    database.exec(
      `INSERT INTO accounts (id, provider, external_id, created_at, updated_at) VALUES (1, 'chat', '500', 0, 0)`,
    )
    database.exec(
      `INSERT INTO chats (id, account_id, external_id, kind, title, updated_at, created_at)
       VALUES (1, 1, '7', 'group', 'Synthetic', 0, 0)`,
    )
    const insert = database.prepare(
      `INSERT INTO messages (chat_id, account_id, external_id, sent_at, text, created_at, source, updated_at)
       VALUES (1, 1, ?, ?, ?, 0, 'fetch', 0)`,
    )
    database.exec("BEGIN")
    for (let n = 1; n <= 2_000; n++) insert.run(`old-${n}`, n * 1000, `synthetic message ${n} `.repeat(60))
    database.exec("COMMIT")
    database.exec("DELETE FROM messages WHERE rowid % 3 != 0")
    database.exec("PRAGMA wal_checkpoint(TRUNCATE)")
  } finally {
    database.close()
  }
}

const storeIn = async () => {
  const root = mkdtempSync(join(tmpdir(), "serve-compact-"))
  const store = join(root, "m.db")
  await fragmented(store)
  return { root, store, configFile: join(root, "config.json") }
}

const scheduleFor = (store: string, configFile: string, now: Date, idle = true) => {
  const notes: ServeNotice[] = []
  let stopped = 0
  const schedule = compactSchedule({
    store,
    configFile,
    tool: "chat",
    stop: () => stopped++,
    note: (notice) => notes.push(notice),
    warn: (notice) => notes.push(notice),
    now: () => now,
    idle: () => idle,
  })
  return { schedule, notes, stopped: () => stopped }
}

const markAt = (store: string, time: Date, pagesAfter = 1) =>
  writeFileSync(
    compactMarkPath(store),
    JSON.stringify({
      at: time.toISOString(),
      tool: "chat",
      bytes_before: 1,
      bytes_after: 1,
      pages_after: pagesAfter,
      seconds: 1,
    }),
  )

const pagesOf = (store: string) => statSync(store).size / 4096

describe("serve's weekly compact check", () => {
  it("**asks for a compact only between 2:00 and 5:00 local time**", async () => {
    const { store, configFile } = await storeIn()
    for (const hour of [1, 5, 14, 23]) {
      const { schedule, stopped, notes } = scheduleFor(store, configFile, at(14, hour))
      expect(await schedule.check()).toBe(false)
      expect(stopped()).toBe(0)
      expect(notes).toEqual([])
    }
    for (const hour of [2, 4]) {
      const { schedule, stopped } = scheduleFor(store, configFile, at(14, hour))
      expect(await schedule.check()).toBe(true)
      expect(schedule.requested()).toBe(true)
      expect(stopped()).toBe(1)
    }
  })

  it("**asks at most once a week**", async () => {
    const { store, configFile } = await storeIn()
    markAt(store, new Date(at(14, 3).getTime() - WEEK + 60_000))
    expect(await scheduleFor(store, configFile, at(14, 3)).schedule.check()).toBe(false)
    markAt(store, new Date(at(14, 3).getTime() - WEEK - 60_000))
    expect(await scheduleFor(store, configFile, at(14, 3)).schedule.check()).toBe(true)
  })

  it("says once why it skipped inside the window: off, busy computer, nothing to give back", async () => {
    const { store, configFile } = await storeIn()
    const busy = scheduleFor(store, configFile, at(14, 3), false)
    expect(await busy.schedule.check()).toBe(false)
    expect(await busy.schedule.check()).toBe(false)
    expect(busy.notes).toEqual([
      {
        code: "compact_skipped",
        text: "the store was not compacted: the computer is busy",
        detail: "the computer is busy",
      },
    ])

    writeFileSync(configFile, JSON.stringify({ [COMPACT_SETTING]: "off" }))
    const off = scheduleFor(store, configFile, at(14, 3))
    expect(await off.schedule.check()).toBe(false)
    expect(off.notes).toEqual([])
  })

  it.runIf(process.platform === "linux")("**does not try again the same night after a compact failed**", async () => {
    const { store, configFile } = await storeIn()
    const { schedule, notes, stopped } = scheduleFor(store, configFile, at(14, 3))
    expect(await schedule.check()).toBe(true)
    const held = await openCache(store)
    try {
      expect(await schedule.run()).toBeUndefined()
    } finally {
      held.close()
    }
    expect(notes.at(-1)).toMatchObject({ code: "compact_failed", errorCode: "store.in-use" })
    expect(schedule.requested()).toBe(false)
    expect(await schedule.check()).toBe(false)
    expect(stopped()).toBe(1)
  })

  it("skips a store with too little to give back, saying the numbers", async () => {
    const root = mkdtempSync(join(tmpdir(), "serve-compact-"))
    const store = join(root, "m.db")
    const database = await openCache(store)
    migrate(database)
    database.close()
    markAt(store, new Date(at(1, 3)), pagesOf(store))
    const { schedule, notes } = scheduleFor(store, join(root, "config.json"), at(14, 3))
    expect(await schedule.check()).toBe(false)
    expect(notes[0]?.detail).toMatch(/% free and .*% added since the last compact, both under the threshold/)
  })
})

const hit = (id: string): MessageHit => ({
  id,
  chatId: "7",
  chatTitle: "Synthetic",
  senderId: "9",
  senderName: "Olga",
  timestamp: "2026-12-14T02:30:00.000Z",
  editedAt: null,
  text: `live ${id}`,
  outgoing: false,
  attachments: [],
  replyTo: null,
  forwardedFrom: null,
  reactions: null,
})

describe("serve compacting the store", () => {
  it("**stops listening, compacts with its own store closed, and listens again, keeping what arrived**", async () => {
    const { root, store } = await storeIn()
    const env = { CHAT_PROFILE: "default", CHAT_STATE_DIR: join(root, "state"), MESSAGING_STORE: store }
    // Serve's index upkeep reuses free pages as it starts, so the pages added since a compact a week ago decide here.
    markAt(store, new Date(at(1, 3)), 1)
    const bytes = statSync(store).size
    const asked: ConnectOptions[] = []
    let listened = 0
    const stop = new AbortController()
    const failsafe = setTimeout(() => stop.abort(), 10_000)
    const messenger: Messenger = {
      app,
      provider: "chat",
      resolveSettings: settingsFor(app).resolveSettings,
      connect: async (_: unknown, __: unknown, options?: ConnectOptions) => {
        asked.push(options ?? {})
        return {
          self: () => "500",
          close: async () => {},
          watch: async (onEvent: (event: MessageEvent) => void, signal: AbortSignal, onReady?: () => void) => {
            listened++
            onReady?.()
            onEvent({ event: "message", message: hit(String(listened)) })
            if (listened === 2) setTimeout(() => stop.abort(), 50)
            await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))
          },
        } as unknown as MessengerAdapter
      },
      chatArgument: "a chat",
    }
    const streams = captureStreams()

    const code = await run(
      ["serve", "--json"],
      { app, commands: () => [serveCommand(messenger)] },
      {
        streams,
        tty: false,
        env,
        signal: stop.signal,
        compact: { everyMs: 20, now: () => at(14, 3), idle: () => true },
      },
    )
    clearTimeout(failsafe)

    expect(code, streams.stderr.join("\n")).toBe(0)
    expect(listened, streams.stderr.join("\n")).toBe(2)
    expect(asked).toHaveLength(2)
    expect(JSON.parse(streams.stdout[0] ?? "{}").item).toMatchObject({ kept: { message: 2 } })
    expect(readCompactMark(store)?.at).not.toBe(at(1, 3).toISOString())
    expect(readCompactMark(store)).toMatchObject({ tool: "chat" })
    const database = await openCache(store)
    try {
      expect(database.prepare("PRAGMA quick_check").get()?.quick_check).toBe("ok")
      expect(Number(database.prepare("PRAGMA freelist_count").get()?.freelist_count)).toBeLessThan(bytes / 4096 / 20)
      const live = database.prepare("SELECT count(*) AS n FROM messages WHERE text LIKE 'live %'").get()
      expect(Number(live?.n)).toBe(2)
    } finally {
      database.close()
    }
  })
})
