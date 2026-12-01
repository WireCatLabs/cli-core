import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { seedCodeStore } from "../testing/code-store.js"
import { rollBackTo } from "../testing/older-store.js"
import { openCache } from "./open.js"
import { openStore } from "./store.js"

it("gives a version 82 file the code tables, with their word and title indexes kept by triggers", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "version-83-")), "wirecat.db")
  await (await openStore({ path })).close()
  const old = await openCache(path)
  rollBackTo(old, 83)
  expect(old.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'code\\_%' ESCAPE '\\'").all()).toEqual([])
  old.close()

  await (await openStore({ path })).close()
  const database = await openCache(path)
  try {
    expect(database.prepare("SELECT max(version) AS v FROM schema_migrations").get()?.v).toBeGreaterThanOrEqual(83)
    seedCodeStore(database, { revisions: 20, changes: 4, releasesPerRepository: 1 })
    const match = (index: string, query: string) =>
      Number(database.prepare(`SELECT count(*) AS n FROM ${index} WHERE ${index} MATCH ?`).get(query)?.n)
    expect(match("code_change_words", "change")).toBe(4)
    for (const [index, table] of [
      ["code_repository_words", "code_repositories"],
      ["code_revision_words", "code_revisions"],
      ["code_review_words", "code_reviews"],
      ["code_comment_words", "code_comments"],
      ["code_release_words", "code_releases"],
    ])
      expect([index, Number(database.prepare(`SELECT count(*) AS n FROM ${index}`).get()?.n)]).toEqual([
        index,
        Number(database.prepare(`SELECT count(*) AS n FROM ${table} WHERE normalized_text <> ''`).get()?.n),
      ])
    database.exec("UPDATE code_changes SET title = 'Rename', normalized_text = 'rename' WHERE number = 1")
    expect([match("code_change_words", "rename"), match("code_change_titles_fts", "ename")]).toEqual([3, 3])
    database.exec("DELETE FROM code_comments; DELETE FROM code_reviews")
    expect(match("code_comment_words", "retry")).toBe(0)
  } finally {
    database.close()
  }
})
