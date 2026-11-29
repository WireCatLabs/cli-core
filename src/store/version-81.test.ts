import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { rollBackTo } from "../testing/older-store.js"
import { openCache } from "./open.js"
import { TITLE_INDEXES } from "./sqlite/title-trigrams.js"
import { type MessageStore, openStore } from "./store.js"

const handles: { close(): unknown }[] = []
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close()
})

const versionEighty = async () => {
  const path = join(mkdtempSync(join(tmpdir(), "version-81-")), "store.db")
  const store = await openStore({ path })
  const folder = (await store.notes.addFolder({ name: "Synthetic notes" })).id
  for (const title of ["АсикМайнерВэлью", "Ёлка в Валенсии", "AsicMinerValue", "Plan", "Miner"])
    await store.notes.saveFileNote({ folderId: folder, path: `${title}.md`, title, text: "synthetic" })
  await store.close()
  const old = await openCache(path)
  rollBackTo(old, 81)
  old.close()
  return path
}

const tiers = async (store: MessageStore, words: string) =>
  (await store.titles.holding("document", words)).map(({ tier }) => tier)

it("indexes the titles a version 80 store already held, in any letter case, Cyrillic too, ё and е either way", async () => {
  const path = await versionEighty()
  const store = await openStore({ path })
  handles.push(store)
  const database = await openCache(path)
  handles.push(database)
  const tables = database
    .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE '%_fts'")
    .all()
    .map(({ name }) => String(name))
  expect(tables).toEqual(expect.arrayContaining(Object.values(TITLE_INDEXES).map(({ table }) => table)))
  const title = async (words: string) => {
    const hits = await store.titles.holding("document", words)
    return hits.map(({ id }) => database.prepare("SELECT title FROM documents WHERE id = ?").get(id)?.title)
  }
  expect(await title("miner")).toEqual(["Miner", "AsicMinerValue"])
  expect(await title("МАЙН")).toEqual(["АсикМайнерВэлью"])
  expect(await title("елк")).toEqual(["Ёлка в Валенсии"])
  expect(await title("ёлка валенс")).toEqual(["Ёлка в Валенсии"])
  expect(await title("an")).toEqual([])
  expect(await title("a")).toEqual([])
})

it("ranks an equal title first, then whole words, word starts and pieces inside a word", async () => {
  const store = await openStore({ path: await versionEighty() })
  handles.push(store)
  expect(await tiers(store, "miner")).toEqual(["equal", "inside"])
  expect(await tiers(store, "asic")).toEqual(["start"])
  expect(await tiers(store, "valencia")).toEqual([])
})

it("keeps the indexes in step with inserts, renames and deletes", async () => {
  const path = await versionEighty()
  const store = await openStore({ path })
  handles.push(store)
  const database = await openCache(path)
  handles.push(database)
  database.exec("UPDATE documents SET title = 'Квартальный ОТЧЁТ', file_name = 'q.md' WHERE title = 'Plan'")
  database.exec("UPDATE files SET name = 'q.md' WHERE name = 'Plan.md'")
  expect(await store.titles.holding("document", "отчет")).toHaveLength(1)
  expect(await store.titles.holding("document", "plan")).toEqual([])
  database.exec(`INSERT INTO attachments (attachable_type, attachable_id, position, kind, name, created_at, updated_at)
    VALUES ('message', 999, 0, 'file', 'ReportAsicMiner.pdf', 0, 0)`)
  const [attachment] = await store.titles.holding("attachment", "miner")
  expect(attachment?.tier).toBe("inside")
  database.prepare("DELETE FROM attachments WHERE id = ?").run(attachment?.id ?? 0)
  expect(await store.titles.holding("attachment", "miner")).toEqual([])
})
