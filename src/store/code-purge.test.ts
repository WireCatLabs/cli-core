import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { seedCodeStore } from "../testing/code-store.js"
import type { CacheDatabase } from "./driver.js"
import { migrate } from "./migrations.js"
import { openCache } from "./open.js"
import { ErasePlan } from "./sqlite/erase-plan.js"
import { openStore } from "./store.js"

const TEXTS = ["code_change", "code_review", "code_comment", "code_revision", "code_release"]

/** Each code table's rows that belong to an account: child lists through their parent, queued texts through theirs. */
const OWNED: Record<string, string> = {
  code_ref_heads: "ref_id IN (SELECT id FROM code_refs WHERE account_id = ?1)",
  code_revision_parents: "revision_id IN (SELECT id FROM code_revisions WHERE account_id = ?1)",
  code_revision_files: "revision_id IN (SELECT id FROM code_revisions WHERE account_id = ?1)",
  code_change_files: "change_id IN (SELECT id FROM code_changes WHERE account_id = ?1)",
  code_change_revisions: "change_id IN (SELECT id FROM code_changes WHERE account_id = ?1)",
  code_mention_pending: [
    ...TEXTS.map((type) => `source_type = '${type}' AND source_id IN (SELECT id FROM ${type}s WHERE account_id = ?1)`),
    "source_type = 'tracker_item' AND source_id IN (SELECT id FROM tracker_items WHERE account_id = ?1)",
  ]
    .map((part) => `(${part})`)
    .join(" OR "),
}

const WORDS = {
  code_repository_words: "code_repositories",
  code_revision_words: "code_revisions",
  code_change_words: "code_changes",
  code_review_words: "code_reviews",
  code_comment_words: "code_comments",
  code_release_words: "code_releases",
}

const codeTables = (database: CacheDatabase): string[] =>
  database
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'code\\_%' ESCAPE '\\' " +
        "AND sql NOT LIKE 'CREATE VIRTUAL%' AND name NOT GLOB '*_words_*' AND name NOT GLOB '*_fts_*' ORDER BY name",
    )
    .all()
    .map((row) => String(row.name))

const owned = (database: CacheDatabase, account: number): Record<string, number> =>
  Object.fromEntries(
    codeTables(database).map((table) => [
      table,
      Number(
        database.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${OWNED[table] ?? "account_id = ?1"}`).get(account)
          ?.n,
      ),
    ]),
  )

it("purges every code row of one account, child lists through their parents, and keeps the other's", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "code-purge-")), "store.db")
  await (await openStore({ path })).close()
  const seeding = await openCache(path)
  const { accounts } = seedCodeStore(seeding, { revisions: 400, changes: 60, releasesPerRepository: 2 })
  for (const account of [accounts.a, accounts.b]) {
    const change = Number(seeding.prepare("SELECT id FROM code_changes WHERE account_id = ? LIMIT 1").get(account)?.id)
    seeding
      .prepare(
        "INSERT INTO mentions (kind, source_type, source_id, source_field, start_offset, end_offset, value, method, " +
          "version, confidence, status, created_at, updated_at) " +
          "VALUES ('url', 'code_change', ?, 'text', 0, 5, 'https://example.com', 'rules', 1, 1, 'found', 0, 0)",
      )
      .run(change)
    seeding.prepare("INSERT INTO code_mention_pending (source_type, source_id) VALUES ('code_change', ?)").run(change)
  }
  seeding
    .prepare("INSERT INTO code_mention_pending (source_type, source_id) SELECT 'tracker_item', id FROM tracker_items")
    .run()
  const tables = codeTables(seeding)
  expect(tables).toHaveLength(16)
  const before = { a: owned(seeding, accounts.a), b: owned(seeding, accounts.b) }
  expect(Object.entries(before.a).filter(([, count]) => count === 0)).toEqual([])
  expect(Object.entries(before.b).filter(([table, count]) => count === 0 && table !== "code_mention_pending")).toEqual(
    [],
  )
  const otherChange = Number(
    seeding.prepare("SELECT id FROM code_changes WHERE account_id = ? LIMIT 1").get(accounts.b)?.id,
  )
  seeding
    .prepare(
      "INSERT INTO code_relations (account_id, kind, from_type, from_id, to_type, target_external_ref, to_id, method, " +
        "confidence, author, seen_at, created_at, updated_at) " +
        "SELECT ?, 'closes', 'code_change', ?, 'tracker_item', 'linear/a/issue/1', id, 'provider', 1, 'sync', 0, 0, 0 " +
        "FROM tracker_items",
    )
    .run(accounts.b, otherChange)
  before.b.code_relations = (before.b.code_relations ?? 0) + 1
  seeding.close()

  const store = await openStore({ path })
  await store.accounts.purge({ provider: "github", account: "synthetic-a" })
  await store.close()

  const database = await openCache(path)
  try {
    const total = (table: string) => Number(database.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n)
    expect(Object.fromEntries(tables.map((table) => [table, total(table)]))).toEqual(before.b)
    expect(owned(database, accounts.b)).toEqual(before.b)
    expect(database.prepare("SELECT source_id FROM mentions WHERE source_type = 'code_change'").all()).toHaveLength(1)
    for (const [index, table] of Object.entries(WORDS))
      expect([index, total(index)]).toEqual([
        index,
        Number(database.prepare(`SELECT count(*) AS n FROM ${table} WHERE normalized_text <> ''`).get()?.n),
      ])
    expect(
      database
        .prepare("SELECT to_id FROM code_relations WHERE target_external_ref = 'linear/a/issue/1' AND account_id = ?")
        .all(accounts.b),
    ).toEqual([{ to_id: null }])
    expect(database.prepare("SELECT * FROM pragma_foreign_key_check").all()).toEqual([])
  } finally {
    database.close()
  }
})

it("detaches a code pointer from an erased row and keeps its type, so it waits as before its target was stored", async () => {
  const database = await openCache(join(mkdtempSync(join(tmpdir(), "code-erase-")), "store.db"))
  try {
    migrate(database)
    const { trackerItem } = seedCodeStore(database, { revisions: 20, changes: 20, releasesPerRepository: 1 })
    const plan = new ErasePlan(database).pointers("tracker_item", "?", [trackerItem])
    expect(plan.blocked).toEqual([])
    plan.run()
    expect(
      database
        .prepare(
          "SELECT DISTINCT to_type, to_id FROM code_relations WHERE kind = 'closes' AND target_external_ref = 'github/a/issue/1'",
        )
        .all(),
    ).toEqual([{ to_type: "tracker_item", to_id: null }])
  } finally {
    database.close()
  }
})
