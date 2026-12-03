import { chmodSync, existsSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CliError } from "@wirecat/cli-base"
import { describe, expect, it } from "vitest"
import { emitQuietly, storeIfHeld, syncEvents } from "../system-events/emit.js"
import { openCache } from "./open.js"
import { pruneLogs } from "./sqlite/log-pruning.js"
import { EVENT_RETENTION, FLOOD_ROWS } from "./sqlite/system-events.js"
import { openStore } from "./store.js"

const DAY = 86_400_000
const START = 1_000 * DAY
const pathOf = () => join(mkdtempSync(join(tmpdir(), "system-events-")), "wirecat.db")

describe("system events", () => {
  it("refuses a type the registry does not list and keeps only the data keys its type allows", async () => {
    const store = await openStore({ path: pathOf(), now: () => START })
    try {
      await expect(store.systemEvents.emit({ type: "sync.exploded", tool: "tg" })).rejects.toMatchObject({
        code: "validation_error",
        details: { reason: "system-events.unknown-type" },
      })
      await store.systemEvents.emit({
        type: "sync.failed",
        tool: "tg",
        profile: "work",
        data: { what: "messages", code: "network_error", fetched: 12, text: "Hello Ann", ms: -5, chats: "3" },
      })
      const { items: events } = await store.systemEvents.list()
      expect(events).toEqual([
        expect.objectContaining({
          type: "sync.failed",
          category: "sync",
          level: "error",
          tool: "tg",
          profile: "work",
          data: { what: "messages", code: "network_error", fetched: 12 },
          count: 1,
        }),
      ])
    } finally {
      await store.close()
    }
  })

  it("collapses a loop into one row, and starts a new one once the window has passed", async () => {
    let now = START
    const store = await openStore({ path: pathOf(), now: () => now })
    try {
      for (let minute = 0; minute < 60; minute++) {
        now = START + minute * 60_000
        await store.systemEvents.emit({ type: "sync.failed", tool: "tg", profile: "work", data: { code: "timeout" } })
      }
      await store.systemEvents.emit({ type: "sync.failed", tool: "tg", profile: "home", data: { code: "timeout" } })
      now += 2 * 3_600_000
      await store.systemEvents.emit({ type: "sync.failed", tool: "tg", profile: "work", data: { code: "timeout" } })
      const { items: events } = await store.systemEvents.list()
      expect(events.map(({ profile, count }) => [profile, count])).toEqual([
        ["work", 60],
        ["home", 1],
        ["work", 1],
      ])
      expect(events[0]?.lastAt).toBe(new Date(START + 59 * 60_000).toISOString())
    } finally {
      await store.close()
    }
  })

  it("writes one events.flooded a day for a type past its daily rows, and folds the rest into its last row", async () => {
    let now = START
    const store = await openStore({ path: pathOf(), now: () => now })
    try {
      for (let row = 0; row < FLOOD_ROWS + 5; row++) {
        now = START + row * 10
        await store.systemEvents.emit({ type: "schedule.finished", tool: "wcat", subject: `schedule:job-${row}` })
      }
      const rows = await store.systemEvents.list({ types: ["schedule.*"], limit: 1000 })
      const flooded = await store.systemEvents.list({ types: ["events.flooded"] })
      expect(rows.items).toHaveLength(1000)
      expect(rows.items.at(-1)?.count).toBe(6)
      expect(flooded.items).toEqual([
        expect.objectContaining({ level: "warning", count: 5, data: { type: "schedule.finished", rows: FLOOD_ROWS } }),
      ])
    } finally {
      await store.close()
    }
  })

  it("filters by type pattern, categories, levels, tools and profile; pages by seq", async () => {
    const store = await openStore({ path: pathOf(), now: () => START })
    try {
      await store.systemEvents.emit({ type: "sync.started", tool: "tg", profile: "work", subject: "a" })
      await store.systemEvents.emit({ type: "sync.finished", tool: "tg", profile: "work", subject: "a" })
      await store.systemEvents.emit({ type: "auth.expired", tool: "mail", profile: "home" })
      await store.systemEvents.emit({ type: "server.started", tool: "tg", profile: "home" })
      const types = async (filter: Parameters<typeof store.systemEvents.list>[0]) =>
        (await store.systemEvents.list(filter)).items.map((event) => event.type)
      expect(await types({ types: ["sync.*"] })).toEqual(["sync.started", "sync.finished"])
      expect(await types({ levels: ["notice", "error"] })).toEqual(["auth.expired", "server.started"])
      expect(await types({ categories: ["auth"] })).toEqual(["auth.expired"])
      expect(await types({ profile: "home", tools: ["tg"] })).toEqual(["server.started"])
      expect(await types({ tools: ["tg", "mail"], levels: ["error"] })).toEqual(["auth.expired"])
      const first = await store.systemEvents.list({ since: 0, limit: 3 })
      expect([first.items.length, first.hasMore, first.head]).toEqual([3, true, 4])
      expect(await types({ since: first.items.at(-1)?.seq ?? 0 })).toEqual(["server.started"])
      await expect(store.systemEvents.list({ types: ["sync.%"] })).rejects.toMatchObject({ code: "validation_error" })
    } finally {
      await store.close()
    }
  })

  it("keeps an error longer than info, moves the floor past what it dropped, and refuses a cursor below it", async () => {
    let now = START
    const path = pathOf()
    const store = await openStore({ path, now: () => now })
    try {
      await store.systemEvents.emit({ type: "sync.failed", tool: "tg", data: { code: "timeout" } })
      await store.systemEvents.emit({ type: "sync.started", tool: "tg" })
      await store.systemEvents.emit({ type: "server.started", tool: "tg" })
      now = START + EVENT_RETENTION.infoMs + DAY
      await store.systemEvents.emit({ type: "sync.finished", tool: "tg" })
      const kept = await store.systemEvents.list({ since: 2 })
      expect(kept.floor).toBe(2)
      expect(kept.items.map((event) => event.type)).toEqual(["server.started", "sync.finished"])
      await expect(store.systemEvents.list({ since: 1 })).rejects.toMatchObject({
        details: { reason: "system-events.truncated", since: 1, floor: 2, head: 4 },
      })
      now = START + EVENT_RETENTION.errorMs + 2 * DAY
      await store.systemEvents.emit({ type: "sync.finished", tool: "tg" })
      expect((await store.systemEvents.list()).items.map((event) => event.seq)).toEqual([5])
    } finally {
      await store.close()
    }
  })

  it("caps the table, dropping the oldest info first", async () => {
    const path = pathOf()
    await (await openStore({ path, now: () => START })).close()
    const database = await openCache(path)
    try {
      database.exec(
        "INSERT INTO system_events (type, category, level, tool, count, at, last_at) " +
          `SELECT 'sync.failed', 'sync', 'error', 'tg', 1, ${START}, ${START}`,
      )
      database.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${EVENT_RETENTION.maxRows + 9}) ` +
          "INSERT INTO system_events (type, category, level, tool, count, at, last_at) " +
          `SELECT 'sync.started', 'sync', 'info', 'tg', 1, ${START}, ${START} FROM n`,
      )
      pruneLogs(database, START + 1)
      const left = database
        .prepare("SELECT count(*) AS n, min(id) AS low FROM system_events WHERE level = 'info'")
        .get()
      expect(Number(database.prepare("SELECT count(*) AS n FROM system_events").get()?.n)).toBe(EVENT_RETENTION.maxRows)
      expect(Number(database.prepare("SELECT count(*) AS n FROM system_events WHERE level = 'error'").get()?.n)).toBe(1)
      expect([Number(left?.n), Number(left?.low)]).toEqual([EVENT_RETENTION.maxRows - 1, 12])
    } finally {
      database.close()
    }
  })

  it("names the store file, so a reader tells a replaced one from the same one", async () => {
    const one = await openStore({ path: pathOf() })
    const other = await openStore({ path: pathOf() })
    try {
      const [first, second] = [await one.systemEvents.position(), await other.systemEvents.position()]
      expect(first.store).toMatch(/^[0-9a-f]{32}$/)
      expect(second.store).not.toBe(first.store)
      expect(first).toMatchObject({ head: 0, floor: 0 })
    } finally {
      await one.close()
      await other.close()
    }
  })

  it("moves a repeat after the newest row, so a recovery written between is never the latest state", async () => {
    let now = START
    const store = await openStore({ path: pathOf(), now: () => now })
    try {
      await store.systemEvents.emit({ type: "sync.failed", tool: "tg", profile: "work", data: { code: "timeout" } })
      now += 1000
      await store.systemEvents.emit({ type: "sync.finished", tool: "tg", profile: "work" })
      now += 1000
      await store.systemEvents.emit({
        type: "sync.failed",
        tool: "tg",
        profile: "work",
        data: { code: "network_error" },
      })
      const { items: events } = await store.systemEvents.list()
      expect(events.map(({ seq, type, count, data }) => [seq, type, count, data.code])).toEqual([
        [2, "sync.finished", 1, undefined],
        [3, "sync.failed", 2, "network_error"],
      ])
      expect(events[1]?.at).toBe(new Date(START).toISOString())
    } finally {
      await store.close()
    }
  })

  it("never fails the command: a sync's end is written once, and a store it cannot write leaves the event out", async () => {
    const path = pathOf()
    await (await openStore({ path })).close()
    const env = { MESSAGING_STORE: path }
    const events = syncEvents(storeIfHeld(env), { tool: "tg", profile: "work", what: "messages" })
    await events.finished({ fetched: 3 })
    await events.failed(new CliError("network_error", "later step"))
    chmodSync(path, 0o444)
    try {
      await expect(emitQuietly(storeIfHeld(env), { type: "sync.started", tool: "tg" })).resolves.toBeUndefined()
    } finally {
      chmodSync(path, 0o644)
    }
    const missing = pathOf()
    await emitQuietly(storeIfHeld({ MESSAGING_STORE: missing }), { type: "sync.started", tool: "tg" })
    expect(existsSync(missing)).toBe(false)
    const store = await openStore({ path })
    try {
      expect((await store.systemEvents.list()).items.map((event) => event.type)).toEqual(["sync.finished"])
    } finally {
      await store.close()
    }
  })
})
