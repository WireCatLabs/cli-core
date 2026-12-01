import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { rollBackTo } from "../testing/older-store.js"
import type { CacheDatabase } from "./driver.js"
import { migrate } from "./migrations.js"
import { openCache } from "./open.js"
import { ISSUE_BY_KEY } from "./sqlite/tracker.js"
import { type AccountKey, openStore } from "./store.js"

const LINEAR: AccountKey = { provider: "linear", account: "workspace" }
const NOW = Date.parse("2026-12-01T12:00:00Z")

const handles: { close(): unknown }[] = []
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close()
})

const versionEightyThree = async () => {
  const path = join(mkdtempSync(join(tmpdir(), "version-84-")), "store.db")
  const store = await openStore({ path })
  await store.tracker.save(LINEAR, "team", [{ externalId: "team-1", name: "Engineering", key: "ENG" }], NOW)
  await store.tracker.save(
    LINEAR,
    "issue",
    [
      { externalId: "issue-1", title: "Synthetic one", key: "ENG-1", team: "team-1" },
      { externalId: "issue-2", title: "Synthetic two", key: "ENG-2", team: "team-1" },
    ],
    NOW,
  )
  await store.close()
  const old = await openCache(path)
  rollBackTo(old, 84)
  old.close()
  return path
}

const planOf = (database: CacheDatabase, sql: string, ...params: (string | number)[]) =>
  database
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...params)
    .map((row) => String(row.detail))

it("finds an issue of a version 83 store by its key from an index, with no backfill", async () => {
  const path = await versionEightyThree()
  const older = await openCache(path)
  handles.push(older)
  expect(older.prepare("SELECT 1 FROM pragma_table_xinfo('tracker_items') WHERE name = 'key_folded'").get()).toBe(
    undefined,
  )
  // A row an older build writes after the upgrade has the column too: SQLite computes it.
  migrate(older)
  older
    .prepare(
      "INSERT INTO tracker_items (account_id, kind, external_id, title, title_folded, normalized_text, data, synced_at) " +
        "SELECT account_id, 'issue', 'issue-3', 'Synthetic three', 'synthetic three', 'synthetic three', ?, ? " +
        "FROM tracker_items WHERE external_id = 'issue-1'",
    )
    .run(JSON.stringify({ externalId: "issue-3", title: "Synthetic three", key: "eng-3" }), NOW)

  const store = await openStore({ path })
  handles.push(store)
  expect((await store.tracker.issueByKey(LINEAR, "eng-2"))?.record.externalId).toBe("issue-2")
  expect((await store.tracker.issueByKey(LINEAR, "ENG-3"))?.record.externalId).toBe("issue-3")
  expect(await store.tracker.issueByKey(LINEAR, "ENG-9")).toBeUndefined()

  expect(planOf(older, `SELECT t.id ${ISSUE_BY_KEY}`, 1, "ENG-2")).toContainEqual(
    expect.stringContaining("USING INDEX tracker_items_by_account_id_key_folded (account_id=? AND key_folded=?)"),
  )
})
