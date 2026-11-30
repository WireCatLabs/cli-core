import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { type MessageStore, openStore } from "../store/store.js"
import { searchNotes } from "./notes-search.js"

const live: MessageStore[] = []
afterEach(async () => {
  for (const store of live.splice(0)) await store.close()
})
const env = { WIRECAT_STATE_DIR: mkdtempSync(join(tmpdir(), "no-model-")) }

const seeded = async (files: { title: string; text: string }[]) => {
  const store = await openStore({
    path: join(mkdtempSync(join(tmpdir(), "title-tier-")), "store.db"),
    now: () => Date.parse("2026-10-01T10:00:00Z"),
  })
  live.push(store)
  const folder = await store.notes.addFolder({ name: "docs" })
  for (const [index, { title, text }] of files.entries())
    await store.notes.saveFileNote({ folderId: folder.id, path: `f${index}.md`, title, text })
  await store.searchIndex.upkeep()
  return { store, folder }
}
const titles = async (
  store: MessageStore,
  query: string,
  options: { exact?: boolean; limit?: number; offset?: number } = {},
) => (await searchNotes(store, query, { env, ...options })).items.map(({ title }) => title)

const filler = Array.from({ length: 3000 }, (_, index) => `filler${index}`).join(" ")
const repeated = Array.from({ length: 12 }, (_, index) => ({
  title: `Note ${index}`,
  text: "quokka plan quokka plan quokka plan",
}))

describe("a title that holds the query comes first", () => {
  it.each([false, true])(
    "ranks a long file whose only match is its title above short files repeating the words (exact=%s)",
    async (exact) => {
      const { store } = await seeded([...repeated, { title: "Quokka plan", text: filler }])
      const hits = (await searchNotes(store, "quokka plan", { env, exact })).items
      expect(hits[0]).toMatchObject({ title: "Quokka plan", found_by: expect.arrayContaining(["title"]) })
      expect(hits).toHaveLength(13)
    },
  )

  it("lifts a title whose capitals are not Latin", async () => {
    const { store } = await seeded([...repeated, { title: "СемЯдро План", text: filler }])
    const hits = (await searchNotes(store, "семядро план", { env })).items
    expect(hits[0]).toMatchObject({ title: "СемЯдро План", found_by: expect.arrayContaining(["title"]) })
    expect(await titles(store, "title:ЯДРО")).toEqual(["СемЯдро План"])
  })

  it("puts a title equal to the query before one that only contains it", async () => {
    const { store } = await seeded([
      { title: "Alpha beta gamma", text: "alpha beta" },
      { title: "Notes", text: "alpha beta alpha beta" },
      { title: "ALPHA beta", text: filler },
    ])
    expect((await titles(store, "alpha beta")).slice(0, 2)).toEqual(["ALPHA beta", "Alpha beta gamma"])
  })

  it("lifts a title holding all the words in another order after the phrase titles", async () => {
    const { store } = await seeded([
      ...repeated,
      { title: "Plan: quokka", text: filler },
      { title: "The quokka plan, 2026", text: filler },
      { title: "Quokka plan", text: filler },
    ])
    expect((await titles(store, "quokka plan")).slice(0, 3)).toEqual([
      "Quokka plan",
      "The quokka plan, 2026",
      "Plan: quokka",
    ])
  })

  it("does not lift a title that holds only one of the words", async () => {
    const { store } = await seeded([...repeated, { title: "Quokka", text: filler }])
    const hits = await titles(store, "quokka plan")
    expect(hits).not.toContain("Quokka")
    expect(hits[0]).not.toBe("Quokka")
  })

  it("lists each note once and continues after the tier on page 2", async () => {
    const { store } = await seeded([
      { title: "Quokka plan A", text: filler },
      { title: "Quokka plan B", text: filler },
      ...repeated,
    ])
    const first = await searchNotes(store, "quokka plan", { env, limit: 3 })
    const second = await searchNotes(store, "quokka plan", { env, limit: 3, offset: 3 })
    const all = await titles(store, "quokka plan", { limit: 20 })
    expect(
      first.items
        .slice(0, 2)
        .map(({ title }) => title)
        .sort(),
    ).toEqual(["Quokka plan A", "Quokka plan B"])
    expect([...first.items, ...second.items].map(({ title }) => title)).toEqual(all.slice(0, 6))
    expect(new Set(all).size).toBe(all.length)
    expect(first.hasMore).toBe(true)
  })

  it("leaves a query with syntax in its own order", async () => {
    const { store } = await seeded([...repeated, { title: "Quokka plan", text: filler }])
    for (const query of [
      "title:x OR quokka",
      '"quokka plan" OR quokka',
      "quokka -zebra",
      "quok*",
      "/quok.*/",
      "quokka OR plan",
    ])
      expect(
        (await searchNotes(store, query, { env, limit: 20 })).items.every(
          ({ found_by }) => !found_by.includes("title"),
        ),
      ).toBe(true)
  })

  it("keeps a tag or filter narrowing the tier", async () => {
    const { store, folder } = await seeded([{ title: "Quokka plan", text: "x" }])
    const other = await store.notes.addFolder({ name: "other" })
    await store.notes.saveFileNote({ folderId: other.id, path: "o.md", title: "Quokka plan", text: "x" })
    const hits = (await searchNotes(store, "quokka plan", { env, folderIds: [folder.id] })).items
    expect(hits.map(({ folder_id }) => folder_id)).toEqual([folder.id])
  })
})

describe("a 3+ letter piece inside a title (NEED-167 A)", () => {
  it("finds it below every hit the words found", async () => {
    const { store } = await seeded([
      { title: "AsicMinerValue", text: "synthetic" },
      { title: "Report", text: "the miner went quiet" },
    ])
    const hits = (await searchNotes(store, "miner", { env })).items
    expect(hits.map(({ title, found_by }) => [title, found_by])).toEqual([
      ["Report", ["words"]],
      ["AsicMinerValue", ["title"]],
    ])
  })

  it("folds Cyrillic capitals and reads ё and е either way", async () => {
    const { store } = await seeded([{ title: "НоваяЁЛКА", text: "synthetic" }])
    expect(await titles(store, "елк")).toEqual(["НоваяЁЛКА"])
    expect(await titles(store, "ЁЛК")).toEqual(["НоваяЁЛКА"])
  })

  it("never matches one or two letters inside a title", async () => {
    const { store } = await seeded([{ title: "Plan", text: "synthetic" }])
    expect(await titles(store, "an")).toEqual([])
    expect(await titles(store, "a")).toEqual([])
  })

  it("leaves pieces out with --exact, which asks for words as written", async () => {
    const { store } = await seeded([{ title: "AsicMinerValue", text: "synthetic" }])
    expect(await titles(store, "miner", { exact: true })).toEqual([])
    expect(await titles(store, "asicminervalue", { exact: true })).toEqual(["AsicMinerValue"])
  })
})

describe("a note hit's excerpt", () => {
  it("is a line of the body, not the front matter or the heading the title repeats", async () => {
    const { store } = await seeded([
      { title: "Quokka export", text: "---\nauthor: A\n---\n# Quokka export\n\nAt most 2000 rows per file." },
      { title: "Quokka retries", text: "# Quokka retries\nThree tries, then quokka gives up." },
    ])
    const hits = (await searchNotes(store, "quokka", { env })).items
    expect(Object.fromEntries(hits.map(({ title, excerpt }) => [title, excerpt]))).toEqual({
      "Quokka export": "At most 2000 rows per file.",
      "Quokka retries": "Three tries, then quokka gives up.",
    })
  })

  it("skips front matter closed by ..., after a byte order mark, and shows nothing for a note of front matter alone", async () => {
    const { store } = await seeded([
      { title: "Quokka dots", text: "---\ndate: 2026-03-10\n...\nQuokka runs on Tuesdays." },
      { title: "Quokka mark", text: "\uFEFF---\nauthor: A\n---\nQuokka runs on Thursdays." },
      { title: "Quokka empty", text: "---\nauthor: Quokka\n---\n" },
    ])
    const hits = (await searchNotes(store, "quokka", { env })).items
    expect(Object.fromEntries(hits.map(({ title, excerpt }) => [title, excerpt]))).toEqual({
      "Quokka dots": "Quokka runs on Tuesdays.",
      "Quokka mark": "Quokka runs on Thursdays.",
      "Quokka empty": "",
    })
  })
})
