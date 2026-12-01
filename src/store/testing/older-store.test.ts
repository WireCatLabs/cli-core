import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, it } from "vitest"
import { readsAsIs, rollBackTo } from "../../entries/testing.js"
import { MIGRATIONS } from "../migrations.js"
import { openStore } from "../store.js"

const newest = MIGRATIONS.at(-1)?.version

it("**rolls a store back from a CLI's own connection**, and the next open migrates it again", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "older-store-")), "store.db")
  await (await openStore({ path })).close()
  const version = () => {
    const database = new DatabaseSync(path, { readOnly: true })
    try {
      return database.prepare("SELECT max(version) AS version FROM schema_migrations").get()?.version
    } finally {
      database.close()
    }
  }
  expect(readsAsIs()).toBeLessThanOrEqual(newest ?? 0)

  const database = new DatabaseSync(path)
  rollBackTo(database, readsAsIs())
  database.close()
  expect(version()).toBe(readsAsIs() - 1)

  await (await openStore({ path })).close()
  expect(version()).toBe(newest)
})
