import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { rollBackTo } from "../testing/older-store.js"
import type { CacheDatabase } from "./driver.js"
import { openCache } from "./open.js"
import { type AccountKey, openStore } from "./store.js"

const GITHUB: AccountKey = { provider: "github", account: "github.com/1/acme" }
const NOW = Date.parse("2026-12-01T12:00:00Z")

const handles: { close(): unknown }[] = []
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close()
})

const versionEightyFour = async () => {
  const path = join(mkdtempSync(join(tmpdir(), "version-85-")), "store.db")
  const store = await openStore({ path })
  await store.tracker.save(GITHUB, "team", [{ externalId: "web", name: "web", key: "WEB" }], NOW)
  await store.tracker.save(
    GITHUB,
    "issue",
    [{ externalId: "web#1", title: "Synthetic", key: "WEB-1", team: "web" }],
    NOW,
  )
  await store.close()
  const old = await openCache(path)
  rollBackTo(old, 85)
  old.close()
  return path
}

const planOf = (database: CacheDatabase, sql: string, ...params: (string | number)[]) =>
  database
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...params)
    .map((row) => String(row.detail))

it("keeps a version 84 store's tracker rows in scope, and finds the marked ones from an index", async () => {
  const path = await versionEightyFour()
  const older = await openCache(path)
  expect(older.prepare("SELECT 1 FROM pragma_table_info('tracker_items') WHERE name = 'out_of_scope_at'").get()).toBe(
    undefined,
  )
  older.close()

  const store = await openStore({ path })
  handles.push(store)
  expect((await store.tracker.list(GITHUB, "issue")).items.map((one) => one.outOfScopeAt)).toEqual([null])
  expect(await store.tracker.scopeOut(GITHUB, ["team", "issue"], ["web"], NOW + 1)).toBe(2)
  expect((await store.tracker.list(GITHUB, "issue")).items).toEqual([])
  expect(await store.tracker.scopeOut(GITHUB, ["team", "issue"], ["web"], NOW + 2)).toBe(0)
  expect(await store.tracker.scopeOut(GITHUB, ["team", "issue"], [], NOW + 3)).toBe(2)
  expect((await store.tracker.list(GITHUB, "issue")).items).toHaveLength(1)

  const database = await openCache(path)
  handles.push(database)
  expect(
    planOf(database, "SELECT id FROM tracker_items WHERE account_id = ? AND out_of_scope_at IS NOT NULL", 1),
  ).toContainEqual(expect.stringContaining("USING INDEX tracker_items_out_of_scope (account_id=?)"))
})
