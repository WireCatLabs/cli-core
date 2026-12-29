import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { rollBackTo } from "../testing/older-store.js"
import type { StoreContext } from "./sqlite/open.js"
import { openStoreContext } from "./sqlite/open-store.js"
import { type AccountKey, type MessageStore, openStore } from "./store.js"

const LINEAR: AccountKey = { provider: "linear", account: "workspace" }
const NOW = Date.parse("2026-12-01T12:00:00Z")

const opened: (MessageStore | StoreContext["database"])[] = []
afterEach(async () => {
  for (const one of opened.splice(0)) await one.close()
})

const fresh = () => join(mkdtempSync(join(tmpdir(), "version-96-")), "store.db")

const context = async (path: string) => {
  const found = await openStoreContext({ path, now: () => NOW })
  opened.push(found.database)
  return found
}

const store = async (path: string) => {
  const found = await openStore({ path, now: () => NOW })
  opened.push(found)
  return found
}

const comment = (externalId: string, body: string) => ({ externalId, issue: "issue-1", body })

const saveTwice = async (tracker: MessageStore["tracker"]) => {
  await tracker.save(LINEAR, "issue", [{ externalId: "issue-1", title: "Synthetic one", key: "ENG-1" }], NOW)
  await tracker.save(LINEAR, "comment", [comment("c1", "first"), comment("c2", "second")], NOW)
  await tracker.save(LINEAR, "comment", [comment("c1", "first, edited"), comment("c2", "second, edited")], NOW + 1)
}

it("saves a comment again while its issue waits in the involvement queue", async () => {
  const opened = await store(fresh())
  await saveTwice(opened.tracker)

  expect((await opened.tracker.get(LINEAR, "comment", "c2"))?.record.body).toBe("second, edited")
})

it("repairs the triggers of a version 95 store", async () => {
  const path = fresh()
  rollBackTo((await context(path)).database, 96)

  const upgraded = await store(path)

  await expect(saveTwice(upgraded.tracker)).resolves.toBeUndefined()
})

it("leaves no queue insert that an upsert of the firing statement can turn into an abort", async () => {
  const { database } = await context(fresh())
  const unguarded = database
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'")
    .all()
    .filter((trigger) =>
      [...String(trigger.sql).matchAll(/INSERT OR IGNORE INTO[^;]*;/g)].some(
        ([insert]) => !insert.endsWith("ON CONFLICT DO NOTHING;"),
      ),
    )
    .map((trigger) => trigger.name)

  expect(unguarded).toEqual([])
})
