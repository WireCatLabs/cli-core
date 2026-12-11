import { mkdirSync, mkdtempSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { CliError } from "@wirecat/cli-base"
import { parseLucene } from "@wirecat/cli-base/query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Embedder } from "../embeddings/embed.js"
import { type TextModel, vectorModelKey } from "../embeddings/models.js"
import { meaningWords } from "../search/lucene/meaning-parts.js"
import { SEARCH_QUERY } from "../search/lucene/types.js"
import { openCache } from "../store/open.js"
import { type MessageStore, openStore } from "../store/store.js"
import { envelopeOf, take, upsert } from "../testing/records.js"
import { LONG_PASSAGE_CHARS } from "./excerpt.js"
import { fieldsOfQuery, searchNotes, searchNotesOf } from "./notes-search.js"

const OWNER = { provider: "telegram", account: "100" }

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
const START = Date.UTC(2026, 9, 1, 12)
const opened: MessageStore[] = []
let env: NodeJS.ProcessEnv = {}

beforeEach(() => {
  const state = mkdtempSync(join(tmpdir(), "models-"))
  env = { WIRECAT_STATE_DIR: state }
  mkdirSync(join(state, "models", "text"), { recursive: true })
  symlinkSync(
    fileURLToPath(new URL("../embeddings/fixtures/tiny", import.meta.url)),
    join(state, "models", "text", "e5-small"),
  )
})
afterEach(async () => {
  for (const store of opened.splice(0)) await store.close()
})

type Seed = { title: string; text: string; tags?: string[]; day?: number }

const seeded = async (notes: Seed[], path = join(mkdtempSync(join(tmpdir(), "meaning-filters-")), "store.db")) => {
  let now = START
  const store = await openStore({ path, now: () => now })
  opened.push(store)
  const folder = await store.notes.addFolder({ name: "notes" })
  for (const [index, { title, text, tags, day = 0 }] of notes.entries()) {
    now = START + day * DAY
    const { note } = await store.notes.saveFileNote({ folderId: folder.id, path: `n${index}.md`, title, text })
    if (tags) await store.notes.replaceFileTags(note.id, tags)
  }
  now = START + 30 * DAY
  return store
}

const NOTES: Seed[] = [
  { title: "Harbour plan", text: "the plan for the harbour", tags: ["work"], day: 0 },
  { title: "Garden plan", text: "the plan for the garden", day: 0 },
  { title: "Kitchen", text: "the kitchen tiles", tags: ["work"], day: 5 },
  { title: "Holiday", text: "the trip to the coast", day: 5 },
]

const NEAR = Float32Array.from([1, 0, 0, 0])
const FAR = Float32Array.from([-1, 0, 0, 0])
// The fixture model knows five words; every query reads as NEAR, and each note's vector is set below.
const embedder: Embedder = {
  model: tiny,
  embed: async (texts) => texts.map(() => NEAR),
  close: async () => {},
}
const embedders = { get: async () => embedder }

const vectors = async (store: MessageStore, near: (text: string) => boolean = () => true) => {
  const key = vectorModelKey(tiny)
  const chunks = await store.notes.chunksToEmbed(key, { limit: 10_000 })
  await store.vectors.saveVectors(
    key,
    tiny.dims,
    chunks.map(({ hash, text }) => ({ hash, vector: near(text) ? NEAR : FAR })),
  )
}

const search = async (store: MessageStore, query: string, options: Parameters<typeof searchNotes>[2] = {}) => {
  const found = await searchNotes(store, query, { env, embedders, timezone: "UTC", ...options })
  return { ...found, titles: found.items.map(({ title }) => title).sort() }
}

describe("field terms in the query hold for hits found by meaning", () => {
  it("a query of fields alone lists only the matching notes and is not searched by meaning", async () => {
    const store = await seeded(NOTES)
    await vectors(store)
    const tagged = await search(store, "tag:work")
    expect(tagged.titles).toEqual(["Harbour plan", "Kitchen"])
    expect(tagged.by).toBe("words")
    const dated = await search(store, "date:2026-10-06")
    expect(dated.titles).toEqual(["Holiday", "Kitchen"])
  })

  it("free words drive the meaning half, and every hit keeps the query's tag and date", async () => {
    const store = await seeded(NOTES)
    await vectors(store)
    const found = await search(store, "plan tag:work")
    expect(found.by).toBe("words and meaning")
    expect(found.titles).toEqual(["Harbour plan", "Kitchen"])
    expect(found.items.find(({ title }) => title === "Kitchen")?.found_by).toEqual(["meaning"])
    expect((await search(store, "plan")).titles).toEqual(["Garden plan", "Harbour plan", "Holiday", "Kitchen"])
    expect((await search(store, "plan date>=2026-10-03")).titles).toEqual(["Holiday", "Kitchen"])
  })

  it("an excluded field or word removes meaning hits too", async () => {
    const store = await seeded(NOTES)
    await vectors(store)
    expect((await search(store, "plan -tag:work")).titles).toEqual(["Garden plan", "Holiday"])
    expect((await search(store, "plan -kitchen")).titles).toEqual(["Garden plan", "Harbour plan", "Holiday"])
  })

  it("a field joined by OR to the words narrows nothing", async () => {
    const store = await seeded(NOTES)
    await vectors(store)
    expect((await search(store, "plan OR tag:work")).titles).toEqual([
      "Garden plan",
      "Harbour plan",
      "Holiday",
      "Kitchen",
    ])
  })

  it("--filter checks every meaning candidate, however many notes it matches", async () => {
    const notes: Seed[] = [
      { title: "Lighthouse", text: "the old lighthouse", tags: ["work"], day: 0 },
      ...Array.from({ length: 520 }, (_, index) => ({
        title: `Filler ${index}`,
        text: `filler ${index}`,
        tags: ["work"],
        day: 1,
      })),
    ]
    const store = await seeded(notes)
    await vectors(store, (text) => text.includes("lighthouse"))
    const found = await search(store, "beacon", { filter: "tag:work" })
    expect(found.items[0]).toMatchObject({ title: "Lighthouse", found_by: ["meaning"] })
  })
})

describe("meaning inside a narrow filter", () => {
  const MID = Float32Array.from([0.6, 0.8, 0, 0])
  // 60 notes outside the filter are nearer than the 3 inside, so the nearest 50 overall hold none of the filter's.
  const crowded = async () => {
    const store = await seeded([
      ...Array.from({ length: 3 }, (_, index) => ({
        title: `Inside ${index}`,
        text: `inside ${index}`,
        tags: ["work"],
      })),
      ...Array.from({ length: 60 }, (_, index) => ({ title: `Outside ${index}`, text: `outside ${index}` })),
    ])
    const key = vectorModelKey(tiny)
    const chunks = await store.notes.chunksToEmbed(key, { limit: 10_000 })
    await store.vectors.saveVectors(
      key,
      tiny.dims,
      chunks.map(({ hash, text }) => ({ hash, vector: text.includes("inside") ? MID : NEAR })),
    )
    return store
  }

  it("ranks every note of the filter by meaning, not only those among the nearest overall", async () => {
    const store = await crowded()
    const found = await search(store, "beacon tag:work")
    expect(found.titles).toEqual(["Inside 0", "Inside 1", "Inside 2"])
    expect(found.items.every(({ found_by }) => found_by.includes("meaning"))).toBe(true)
    expect(found.total).toEqual({ value: 3, relation: "eq" })
  })

  it("falls back to the nearest overall when listing the filter's notes is too costly", async () => {
    const store = await crowded()
    vi.spyOn(store.notes, "matchingRefs").mockRejectedValueOnce(
      new CliError("validation_error", "too large", { reason: "query.too-large" }),
    )
    expect((await search(store, "beacon tag:work")).titles).toEqual([])
  })

  it("scores only the live notes among those it is given", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "meaning-filters-")), "store.db")
    const store = await seeded(NOTES, path)
    await vectors(store)
    const database = await openCache(path)
    const refs = database
      .prepare("SELECT id FROM documents WHERE kind <> 'folder' ORDER BY id")
      .all()
      .map(({ id }) => `document:${id}`)
    database.prepare("UPDATE documents SET deleted_at = 1 WHERE title = 'Kitchen'").run()
    const kitchen = database.prepare("SELECT id FROM documents WHERE title = 'Kitchen'").get()?.id
    database.close()
    const scored = await store.notes.scoreNotes(vectorModelKey(tiny), NEAR, refs)
    expect(scored.map(({ ref }) => ref).sort()).toEqual(refs.filter((ref) => ref !== `document:${kitchen}`).sort())
    expect(refs).toHaveLength(4)
  })

  it("a total past the nearest notes it read is a lower bound", async () => {
    const store = await crowded()
    expect((await search(store, "beacon")).total).toEqual({ value: 50, relation: "gte" })
  })
})

describe("the total of a notes search", () => {
  it("counts the notes the words find and those found by meaning, every page together", async () => {
    const store = await seeded(NOTES)
    await vectors(store)
    expect((await search(store, "tag:work", { limit: 1 })).total).toEqual({ value: 2, relation: "eq" })
    expect((await search(store, "plan tag:work", { limit: 1 })).total).toEqual({ value: 2, relation: "eq" })
    expect((await search(store, "plan", { exact: true })).total).toEqual({ value: 2, relation: "eq" })
  })
})

describe("the parts of a query the meaning half reads", () => {
  const root = (query: string) => parseLucene(query, { ...SEARCH_QUERY, defaultField: "text" }).root
  const fields = (query: string) => {
    const node = fieldsOfQuery(root(query))
    return node === undefined ? undefined : JSON.stringify(node, ["kind", "field", "value", "occur", "clauses", "node"])
  }

  it.each([
    ["plan", undefined],
    ['"harbour plan" OR garden', undefined],
    ["date:today", JSON.stringify({ kind: "predicate", field: "date", value: "today" })],
  ])("%s narrows meaning hits to %s", (query, expected) => {
    expect(fields(query)).toBe(expected)
  })

  it("keeps an excluded word and stands in for a wanted one", () => {
    expect(fields("plan -kitchen")).toContain('"field":"in","value":"notes"')
    expect(fields("plan -kitchen")).toContain(
      '"occur":"must_not","node":{"kind":"predicate","field":"text","value":"kitchen"',
    )
  })

  it.each([
    ["plan tag:work", "plan"],
    ['"harbour plan" -kitchen date>=30d', "harbour plan"],
    ["date:today", ""],
    ["budg* source:file", ""],
  ])("embeds %s as %j", (query, words) => {
    expect(meaningWords(root(query))).toBe(words)
  })
})

describe("a question worded differently from its note", () => {
  it("brings the note meaning ranks first onto the first page, though words rank it last", async () => {
    const store = await seeded([
      ...["one", "two", "three", "four"].map((n) => ({
        title: `Memo ${n}`,
        text: `the harbour offsite advance is planned, part ${n}`,
      })),
      { title: "Memo five", text: "Tess paid the harbour retreat deposit" },
    ])
    await vectors(store, (text) => text.includes("Tess"))

    const found = await search(store, "Who put down the money for the harbour offsite advance?", {
      discover: true,
      limit: 2,
    })

    expect(found.titles).toContain("Memo five")
  })
})

describe("an import-only account's documents", () => {
  it("are found by meaning, and only that account's with --source", async () => {
    const store = await seeded(NOTES)
    const imported = (provider: string, account: string, title: string, text: string) =>
      take(store, envelopeOf([upsert("document", title, { title, text })], { provider, account, batch: "b1" }), {
        account,
      })
    await imported("phone", "office-pbx", "Call transcript", "the tenant called")
    await imported("import", "crm-notes", "CRM note", "the tenant wrote")
    await vectors(store, (text) => text.includes("tenant"))
    const all = await searchNotesOf(store, OWNER, "plan", { env, embedders, timezone: "UTC", limit: 20 })
    expect(all.items.filter(({ found_by }) => found_by.includes("meaning")).map(({ title }) => title)).toEqual(
      expect.arrayContaining(["Call transcript", "CRM note"]),
    )
    const one = await searchNotesOf(store, OWNER, "plan", {
      accounts: "phone:office-pbx",
      env,
      embedders,
      timezone: "UTC",
      limit: 20,
    })
    expect(one.items.map(({ title, found_by }) => [title, found_by])).toEqual([["Call transcript", ["meaning"]]])
  })
})

describe("a long note found by meaning", () => {
  const filler = (word: string) => `${word} went on as usual that week. `.repeat(60)
  const text = [filler("Breakfast"), "The rent is due on the 11th of each month from April.", filler("Laundry")].join(
    "\n",
  )

  it("**shows the passage of its best chunk**, where the asked value is, not the note's head", async () => {
    const store = await seeded([{ title: "Flat notes", text }])
    await vectors(store, (chunk) => chunk.includes("rent is due"))

    const [hit] = (await search(store, "when do I pay the landlord")).items

    expect(hit?.found_by).toEqual(["meaning"])
    expect(hit?.excerpt).toContain("The rent is due on the 11th of each month from April.")
    expect(hit?.excerpt.length).toBeLessThanOrEqual(LONG_PASSAGE_CHARS + 2)
    expect(hit?.excerpt.startsWith("…")).toBe(true)
  })

  it("leaves the front matter out of a passage from the note's first chunk", async () => {
    const front = `---\nreviewer: Hidden Name\n---\n${text}`
    const store = await seeded([{ title: "Flat notes", text: front }])
    await vectors(store, (chunk) => chunk.includes("reviewer"))

    const [hit] = (await search(store, "when do I pay the landlord")).items

    expect(hit?.excerpt).not.toContain("reviewer")
    expect(hit?.excerpt.startsWith("Breakfast went on")).toBe(true)
  })

  it("keeps the line the words matched when the best chunk by meaning holds none of them", async () => {
    const store = await seeded([{ title: "Flat notes", text }])
    await vectors(store, (chunk) => chunk.includes("Laundry") && !chunk.includes("rent"))

    const [hit] = (await search(store, "rent")).items

    expect(hit?.found_by).toEqual(["words", "meaning"])
    expect(hit?.excerpt).toContain("The rent is due on the 11th")
  })

  it("keeps a short note whole", async () => {
    const store = await seeded([{ title: "Flat", text: "Breakfast first. The rent is due on the 11th." }])
    await vectors(store)

    const [hit] = (await search(store, "when do I pay the landlord")).items

    expect(hit?.excerpt).toBe("Breakfast first. The rent is due on the 11th.")
  })
})
