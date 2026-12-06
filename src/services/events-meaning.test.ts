import { mkdirSync, mkdtempSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useProviders } from "../domain/providers.js"
import type { TextModel } from "../embeddings/models.js"
import type { EntryInput } from "../meetings/index.js"
import { openCache } from "../store/open.js"
import { type MessageStore, openStore } from "../store/store.js"
import { searchEvents } from "./events-search.js"
import { embedEvents } from "./notes-search.js"
import { searchAll } from "./search-all.js"

const tiny: TextModel = {
  id: "e5-small",
  title: "the tiny fixture under the default model's name",
  languages: "test",
  licence: "none",
  dims: 4,
  maxTokens: 64,
  chunksPerSecond: 1,
  pooling: "mean",
  prefix: { query: "", passage: "" },
  onnx: "onnx/model.onnx",
  files: [{ name: "onnx/model.onnx", url: "", sha256: "", bytes: 318 }],
}

vi.mock("../embeddings/models.js", async (original) => {
  const real = await original<typeof import("../embeddings/models.js")>()
  return { ...real, textModel: (id: string) => (id === "e5-small" ? tiny : real.textModel(id)), meaningFloor: () => 0 }
})

const DAY = 86_400_000
const NOW = Date.UTC(2026, 9, 26, 12)
const opened: MessageStore[] = []

let models = ""
beforeEach(() => {
  models = mkdtempSync(join(tmpdir(), "models-"))
  vi.stubEnv("WIRECAT_STATE_DIR", models)
})
afterEach(async () => {
  vi.unstubAllEnvs()
  useProviders([])
  for (const store of opened.splice(0)) await store.close()
})

const download = () => {
  mkdirSync(join(models, "models", "text"), { recursive: true })
  symlinkSync(
    fileURLToPath(new URL("../embeddings/fixtures/tiny", import.meta.url)),
    join(models, "models", "text", "e5-small"),
  )
}

const entry = (externalId: string, title: string, startsAt: number, extra: Partial<EntryInput> = {}): EntryInput => ({
  externalId,
  kind: "single",
  status: "confirmed",
  title,
  startsAt,
  endsAt: startsAt + 3_600_000,
  ...extra,
})

const calendarStore = async (
  entries: EntryInput[],
  path = join(mkdtempSync(join(tmpdir(), "events-")), "store.db"),
) => {
  const store = await openStore({ path, now: () => NOW })
  opened.push(store)
  await store.accounts.registerProvider({ name: "google-calendar", kind: "events", aliases: ["gcal"], command: "gcal" })
  const accountId = await store.accounts.saveAccount(
    { provider: "google-calendar", account: "owner-1" },
    { name: null },
  )
  const [calendar] = await store.calendar.saveCalendars(
    accountId,
    [
      {
        externalId: "primary",
        title: "Work",
        timezone: "UTC",
        accessRole: "owner",
        primary: true,
        syncByDefault: true,
      },
    ],
    1,
  )
  await store.calendar.saveEntries(calendar?.id as number, entries, 1)
  return store
}

const weekly = (id: string, title: string, weeks: number) => [
  entry(id, title, NOW, { kind: "series", recurrence: ["RRULE:FREQ=WEEKLY"] }),
  ...Array.from({ length: weeks }, (_, week) =>
    entry(`${id}_${week}`, title, NOW + week * 7 * DAY, {
      kind: "occurrence",
      seriesExternalId: id,
      originalStartsAt: NOW + week * 7 * DAY,
    }),
  ),
]

describe("calendar events by meaning", () => {
  it("embeds a weekly series' one text once and finds it by a word of the same meaning", async () => {
    download()
    const store = await calendarStore([...weekly("s1", "cat", 52), entry("z", "zebra", NOW + DAY)])

    expect(await embedEvents(store, { threads: 1 })).toEqual({
      model: "e5-small",
      embedded: 2,
      left: false,
      remaining: 0,
    })
    const found = await searchEvents(store, "kitten")

    expect(found.by).toBe("words and meaning")
    expect(found.items[0]).toMatchObject({ title: "cat", occurrences: 52, found_by: ["meaning"] })
  })

  it("stops before the deadline's margin or a cancel, between batches, and says how many pieces are left", async () => {
    download()
    const words = ["cat", "dog", "fish", "kitten", "zebra"]
    const titles = words.flatMap((one, at) => words.slice(at + 1).map((two) => `${one} ${two}`))
    const store = await calendarStore(titles.map((title, day) => entry(`e${day}`, title, NOW + day * DAY)))
    const late = { endsAt: Date.now() + 1_000, ms: 45_000 }
    expect(await embedEvents(store, { threads: 1, deadline: late })).toEqual({
      model: "e5-small",
      embedded: 0,
      left: true,
      stopped: "deadline",
      remaining: 10,
    })
    const stop = new AbortController()
    const save = store.vectors.saveVectors.bind(store.vectors)
    store.vectors.saveVectors = async (...args) => {
      await save(...args)
      stop.abort()
    }
    expect(await embedEvents(store, { threads: 1, signal: stop.signal })).toMatchObject({
      embedded: 8,
      left: true,
      stopped: "cancelled",
      remaining: 2,
    })
    expect(await embedEvents(store, { threads: 1 })).toEqual({
      model: "e5-small",
      embedded: 2,
      left: false,
      remaining: 0,
    })
  })

  it("answers done, not stopped, when the last batch ends as the run is cut", async () => {
    download()
    const store = await calendarStore([entry("a", "cat", NOW), entry("b", "dog", NOW + DAY)])
    const stop = new AbortController()
    const save = store.vectors.saveVectors.bind(store.vectors)
    store.vectors.saveVectors = async (...args) => {
      await save(...args)
      stop.abort()
    }
    expect(await embedEvents(store, { threads: 1, signal: stop.signal })).toEqual({
      model: "e5-small",
      embedded: 2,
      left: false,
      remaining: 0,
    })
  })

  it("marks a hit found both ways once per series", async () => {
    download()
    const store = await calendarStore(weekly("s1", "cat", 3))
    await embedEvents(store, { threads: 1 })

    const found = await searchEvents(store, "cat")

    expect(found.items).toHaveLength(1)
    expect(found.items[0]?.found_by).toEqual(["words", "meaning"])
  })

  it("leaves meaning out, and says why, without the model, for --exact and for a query with fields", async () => {
    const store = await calendarStore([entry("a", "cat", NOW)])
    expect((await searchEvents(store, "cat")).meaning_skipped).toMatch(/not downloaded/)
    download()
    expect((await searchEvents(store, "cat")).meaning_skipped).toMatch(/no event has vectors/)
    await embedEvents(store, { threads: 1 })
    expect((await searchEvents(store, "cat", { exact: true })).meaning_skipped).toMatch(/--exact/)
    expect((await searchEvents(store, "title:cat")).meaning_skipped).toMatch(/fields or operators/)
    expect((await searchEvents(store, "cat")).by).toBe("words and meaning")
  })

  it("never embeds a working-location entry", async () => {
    download()
    const store = await calendarStore([entry("w", "cat", NOW, { eventType: "working-location" })])

    expect(await embedEvents(store, { threads: 1 })).toMatchObject({ embedded: 0 })
  })

  it("finds an event through any account holding a searchable copy, not only the first copy's", async () => {
    download()
    const store = await calendarStore([
      entry("busy", "", NOW + DAY, { title: null, visibility: "private", icalUid: "u" }),
    ])
    const other = await store.accounts.saveAccount({ provider: "google-calendar", account: "owner-2" }, { name: null })
    const [calendar] = await store.calendar.saveCalendars(
      other,
      [
        {
          externalId: "primary",
          title: "Home",
          timezone: "UTC",
          accessRole: "owner",
          primary: true,
          syncByDefault: true,
        },
      ],
      2,
    )
    await store.calendar.saveEntries(calendar?.id as number, [entry("text", "cat", NOW + DAY, { icalUid: "u" })], 2)
    await embedEvents(store, { threads: 1 })
    const meaning = async (account?: string) =>
      (
        await searchEvents(store, "kitten", account ? { accounts: [{ provider: "google-calendar", account }] } : {})
      ).items.map(({ title, found_by }) => [title, found_by])

    expect(await meaning()).toEqual([["cat", ["meaning"]]])
    expect(await meaning("owner-2")).toEqual([["cat", ["meaning"]]])
    expect(await meaning("owner-1")).toEqual([])
  })

  it("tells search all how events were searched", async () => {
    download()
    const store = await calendarStore([entry("a", "cat", NOW)])
    await embedEvents(store, { threads: 1 })

    const found = await searchAll(
      store,
      { provider: "telegram", account: "500" },
      {
        text: "kitten",
        limit: 10,
        only: ["events"],
      },
    )

    expect(found.events).toEqual({ by: "words and meaning" })
    expect(found.items.map(({ kind, foundBy }) => [kind, foundBy])).toEqual([["event", ["meaning"]]])
  })

  it("**embeds a cancelled event** and finds it by meaning, marked cancelled in events search and search all", async () => {
    download()
    const path = join(mkdtempSync(join(tmpdir(), "events-")), "store.db")
    const store = await calendarStore([entry("a", "cat", NOW + DAY), entry("z", "zebra", NOW + DAY)], path)
    const account = await store.accounts.storedAccount({ provider: "google-calendar", account: "owner-1" })
    const [calendar] = await store.calendar.calendars(account.id)
    await store.calendar.saveEntries(calendar?.id as number, [entry("a", "cat", NOW + DAY, { status: "cancelled" })], 2)

    expect(await embedEvents(store, { threads: 1 })).toMatchObject({ embedded: 2, left: false })
    const database = await openCache(path)
    const missing = (status: string) =>
      Number(
        database
          .prepare(
            `SELECT count(*) AS n FROM events e WHERE coalesce(e.status, '') ${status} AND NOT EXISTS (
              SELECT 1 FROM chunks k JOIN embeddings v ON v.content_hash = k.content_hash
              WHERE k.chunkable_type = 'event' AND k.chunkable_id = e.id)`,
          )
          .get()?.n,
      )
    expect([missing("= 'cancelled'"), missing("<> 'cancelled'")]).toEqual([0, 0])
    database.close()

    const events = await searchEvents(store, "kitten")
    expect(events.items[0]).toMatchObject({ title: "cat", status: "cancelled", found_by: ["meaning"] })
    expect(events.items[0]?.excerpt).toMatch(/^Cancelled\./)
    const all = await searchAll(
      store,
      { provider: "telegram", account: "500" },
      { text: "kitten", limit: 10, only: ["events"] },
    )
    expect(all.items[0]).toMatchObject({ title: "cat", foundBy: ["meaning"] })
    expect(all.items[0]?.text).toMatch(/^Cancelled\./)
  })

  it("indexes once the cancelled events a store indexed before they were searched", async () => {
    download()
    const path = join(mkdtempSync(join(tmpdir(), "events-")), "store.db")
    const store = await calendarStore([entry("a", "cat", NOW + DAY)], path)
    const account = await store.accounts.storedAccount({ provider: "google-calendar", account: "owner-1" })
    const [calendar] = await store.calendar.calendars(account.id)
    await store.calendar.saveEntries(calendar?.id as number, [entry("a", "cat", NOW + DAY, { status: "cancelled" })], 2)
    await embedEvents(store, { threads: 1 })
    const database = await openCache(path)
    const chunks = () =>
      Number(database.prepare("SELECT count(*) AS n FROM chunks WHERE chunkable_type = 'event'").get()?.n)
    expect(chunks()).toBe(1)
    database.prepare("DELETE FROM chunks WHERE chunkable_type = 'event'").run()
    database.prepare("DELETE FROM search_index_state WHERE name = 'event_cancelled_indexed'").run()

    expect(await embedEvents(store, { threads: 1 })).toMatchObject({ left: false })
    expect(chunks()).toBe(1)
    database.close()
    expect((await searchEvents(store, "kitten")).items[0]).toMatchObject({ title: "cat", status: "cancelled" })
  })
})
