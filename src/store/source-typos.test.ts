import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseLucene } from "@wirecat/cli-base/query"
import { afterEach, describe, expect, it } from "vitest"
import { sampleMeeting } from "../meetings/testing/index.js"
import { correctWords } from "../search/correct.js"
import type { CacheDatabase } from "./driver.js"
import { migrate } from "./migrations.js"
import { openCache } from "./open.js"
import { fillSearchIndex } from "./sqlite/search-index.js"
import { fillSourceTerms, SOURCE_WORDS, sourceTermsCursor, vocabularyOver } from "./sqlite/words.js"
import { type MessageStore, openStore } from "./store.js"

const closing: { close(): unknown }[] = []
afterEach(async () => {
  for (const one of closing.splice(0)) await one.close()
})

const fresh = () => join(mkdtempSync(join(tmpdir(), "source-typos-")), "store.db")

const database = async (path = fresh()): Promise<CacheDatabase> => {
  const opened = await openCache(path)
  closing.push(opened)
  migrate(opened)
  return opened
}

const words = (db: CacheDatabase, table: string, rows: string[], from = 1) => {
  const insert = db.prepare(`INSERT INTO ${table} (rowid, normalized_text, scope) VALUES (?, ?, 'personal')`)
  for (const [at, text] of rows.entries()) insert.run(from + at, text)
}

/** Messages as a sync stores them; the triggers index their words. */
const messages = (db: CacheDatabase, texts: string[]) => {
  db.exec(
    "INSERT INTO accounts (id, provider, external_id, created_at, updated_at) VALUES (1, 'telegram', '100', 0, 0)",
  )
  db.exec(
    "INSERT INTO chats (id, account_id, external_id, kind, created_at, updated_at) VALUES (1, 1, '-1', 'group', 0, 0)",
  )
  const insert = db.prepare(
    "INSERT INTO messages (id, chat_id, account_id, external_id, sent_at, text, normalized_text, normalizer_version, " +
      "created_at, updated_at, source) VALUES (?, 1, 1, ?, 0, ?, ?, 1, 0, 0, 'history')",
  )
  for (const [at, text] of texts.entries()) insert.run(at + 1, String(at + 1), text, text)
}

const terms = (db: CacheDatabase) =>
  db
    .prepare("SELECT DISTINCT term FROM search_term_trigrams ORDER BY term")
    .all()
    .map((row) => String(row.term))

const corrected = (db: CacheDatabase, tables: readonly string[], typed: string) =>
  correctWords(vocabularyOver({ database: db }, tables), [typed]).then((found) => found.get(typed))

describe("the typo vocabulary of every source", () => {
  it("leaves the messages' own word list alone, so their build later skips none of their words", async () => {
    const db = await database()
    words(db, "note_words", ["zebra"])
    messages(db, ["apple"])

    expect(fillSourceTerms(db)).toBe(1)
    expect(fillSourceTerms(db)).toBe(0)
    expect(db.prepare("SELECT term FROM search_terms").all()).toEqual([])
    fillSearchIndex(db, { now: () => 1 })

    expect(await corrected(db, SOURCE_WORDS.notes, "zebar")).toEqual(["zebra"])
    expect(await corrected(db, SOURCE_WORDS.messages, "appel")).toEqual(["apple"])
  })

  it("keeps a word only one mail holds, and words of digits or over 24 letters, out of the vocabulary", async () => {
    const db = await database()
    fillSearchIndex(db, { now: () => 1 })
    words(db, "email_words", ["invoice qzxjrwv", "invoice r2d2", `invoice ${"a".repeat(25)}`])
    words(db, "meeting_words", ["roadmap"])

    fillSourceTerms(db)

    expect(terms(db)).toEqual(["invoice", "roadmap"])
  })

  it("corrects a typo from the words of its own source only", async () => {
    const db = await database()
    messages(db, ["valencia trip"])
    words(db, "note_words", ["valletta harbour"])
    fillSearchIndex(db, { now: () => 1 })
    fillSourceTerms(db)

    expect(await corrected(db, SOURCE_WORDS.notes, "valetta")).toEqual(["valletta"])
    expect(await corrected(db, SOURCE_WORDS.messages, "valetta")).toBeUndefined()
    expect(await corrected(db, SOURCE_WORDS.messages, "valencai")).toEqual(["valencia"])
    expect(await corrected(db, SOURCE_WORDS.notes, "valencai")).toBeUndefined()
  })

  it("still corrects a message typo when other sources hold hundreds of closer-looking words", async () => {
    const db = await database()
    messages(db, ["valencia"])
    const letters = "abcdefghijklmnopqrstuvwxyz"
    words(
      db,
      "document_words",
      [...letters].flatMap((one) => [...letters].map((two) => `valenca${one}${two}`)),
    )
    fillSearchIndex(db, { now: () => 1 })
    fillSourceTerms(db)

    expect(await corrected(db, SOURCE_WORDS.messages, "valencai")).toEqual(["valencia"])
  })
})

describe("the typo vocabulary scan in slices", () => {
  it("goes on where the last slice stopped, so one query per slice still reaches the last source", async () => {
    const db = await database()
    words(db, "email_words", ["invoice", "invoice"])
    words(db, "note_words", ["zebra"])
    words(db, "transcript_words", ["roadmap"])
    fillSourceTerms(db)
    words(db, "transcript_words", ["quarterly"], 2)
    const cursor = sourceTermsCursor()

    let slices = 0
    while (!cursor.finished && slices < 50) {
      let checks = 0
      fillSourceTerms(db, { until: () => checks++ > 0, cursor })
      slices++
    }

    expect(cursor.finished).toBe(true)
    expect(terms(db)).toContain("quarterly")
  })
})

describe("the typo vocabulary in upkeep", () => {
  const upkeepOnce = async (path: string) => {
    const store = await openStore({ path, now: () => 1000 })
    try {
      return await store.searchIndex.upkeep()
    } finally {
      await store.close()
    }
  }

  it("scans once per store file, though each upkeep opens the store anew, until a source indexes new words", async () => {
    const { path, store } = await openFresh()
    await remember(store, "The landlord wants the keys on Friday")
    await upkeepOnce(path)
    const db = await openCache(path)
    closing.push(db)
    words(db, "note_words", ["zanzibar"], 999)

    expect((await upkeepOnce(path)).done).toBe(true)
    expect(terms(db)).not.toContain("zanzibar")

    await remember(store, "Packing tape ran out")
    await upkeepOnce(path)

    expect(terms(db)).toContain("zanzibar")
  })
})

const openFresh = async () => {
  const path = fresh()
  const store = await openStore({ path, now: () => 1000 })
  closing.push(store)
  return { path, store }
}

const fillVocabulary = async (path: string) => {
  const db = await openCache(path)
  try {
    fillSourceTerms(db)
  } finally {
    db.close()
  }
}

const remember = (store: MessageStore, body: string) =>
  store.notes
    .addNote({ text: `Source of: ${body}` })
    .then((note) => store.memories.add({ kind: "summary", body, scope: "work", evidence: [note.ref], author: "owner" }))

describe("memories search", () => {
  it("finds other forms of a word below the whole word, newest first within each", async () => {
    const { store } = await openFresh()
    await remember(store, "Boxes packed for the move")
    await remember(store, "The packing list is in the drawer")
    await remember(store, "Packing tape ran out")

    expect((await store.memories.search("packing")).items.map(({ body }) => body)).toEqual([
      "Packing tape ran out",
      "The packing list is in the drawer",
      "Boxes packed for the move",
    ])
  })

  it("corrects a typo once the vocabulary holds the memories' words, and never a word a memory holds", async () => {
    const { path, store } = await openFresh()
    await remember(store, "The landlord wants the keys on Friday")
    expect((await store.memories.search("landlrod")).items).toEqual([])

    await fillVocabulary(path)

    expect((await store.memories.search("landlrod")).items.map(({ body }) => body)).toEqual([
      "The landlord wants the keys on Friday",
    ])
    expect((await store.memories.search("keys landlrod")).items).toHaveLength(1)
    expect((await store.memories.search("keys lan")).items).toHaveLength(1)
  })
})

describe("tasks list", () => {
  it("finds a task by another form of a word in its title", async () => {
    const { store } = await openFresh()
    await store.knowledge.addProject({ name: "Moving", key: "MOV", type: "personal" })
    await store.tasks.create({ project: "mov", title: "Packing the kitchen boxes", type: "chore" }, "owner")

    for (const query of ["text:packed", "text:packing", "text:pack", "text:box"])
      expect((await store.tasks.board(parseLucene(query), { limit: 10 })).items.map(({ key }) => key)).toEqual([
        "MOV-1",
      ])
    expect((await store.tasks.board(parseLucene('text:"packed kitchen"'), { limit: 10 })).items).toEqual([])
  })
})

describe("meetings search", () => {
  it("corrects a typo in a word no passage holds, in any alphabet, and leaves a held word alone", async () => {
    const { path, store } = await openFresh()
    const accountId = await store.accounts.saveAccount({ provider: "example", account: "A" }, { name: "A" })
    const input = sampleMeeting()
    input.meeting.accountId = accountId
    const row = input.transcripts[0].rows[0]
    input.transcripts[0].rows.splice(
      0,
      input.transcripts[0].rows.length,
      ...["Trip to Valencia next week", "Обсудили бюджет на квартал"].map((text, position) => ({
        ...row,
        position,
        text,
        speakerParticipantPosition: null,
      })),
    )
    await store.meetings.saveMeeting(input)
    let left: { remaining: number }
    do left = await store.meetings.indexSearch({ accountId, limit: 50 })
    while (left.remaining)

    const hits = async (query: string) =>
      (await store.meetings.searchHits(query, { accountId })).items.map((hit) => [hit.match, hit.corrections])
    expect(await hits("бюджте")).toEqual([])

    await fillVocabulary(path)

    expect(await hits("бюджте")).toEqual([["corrected", [{ from: "бюджте", to: ["бюджет"] }]]])
    expect(await hits("Valencai")).toEqual([["corrected", [{ from: "Valencai", to: ["valencia"] }]]])
    expect(await hits("бюджет")).toEqual([["words", undefined]])
    expect(await hits("exact:бюджте")).toEqual([])
  })
})
