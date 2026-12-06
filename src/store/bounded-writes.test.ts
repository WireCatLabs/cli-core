import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import type { CacheDatabase } from "./driver.js"
import { openCache } from "./open.js"
import { refreshContentChunks } from "./sqlite/content-chunks.js"
import { refreshCrmActivityChunks } from "./sqlite/crm-activity-chunks.js"
import { drainNoteIndex } from "./sqlite/note-index.js"
import { stemmerCache } from "./sqlite/stems.js"
import { refreshTrackerChunks } from "./sqlite/tracker-chunks.js"
import { openStore } from "./store.js"

const LONG = "An invented budget line. ".repeat(28000)

const opened: { close(): unknown }[] = []
afterEach(async () => {
  for (const handle of opened.splice(0)) await handle.close()
})

const fixture = async () => {
  const path = join(mkdtempSync(join(tmpdir(), "bounded-writes-")), "store.db")
  const store = await openStore({ path })
  opened.push(store)
  const accountId = await store.accounts.saveAccount({ provider: "example", account: "alice-example" }, { name: "A" })
  const database = await openCache(path)
  opened.push(database)
  return { store, database, accountId }
}

/** How many rows each commit chunked, read from `count` after every COMMIT on the watched connection. */
const perCommit = (database: CacheDatabase, count: () => number) => {
  const steps: number[] = []
  let before = count()
  const watched: CacheDatabase = {
    exec(sql) {
      database.exec(sql)
      if (sql !== "COMMIT") return
      steps.push(count() - before)
      before = count()
    },
    prepare: (sql) => database.prepare(sql),
    close: () => database.close(),
  }
  return { watched, steps }
}

const chunkedOf = (database: CacheDatabase, type: string) => () =>
  Number(database.prepare("SELECT count(DISTINCT chunkable_id) AS n FROM chunks WHERE chunkable_type = ?").get(type)?.n)

it("indexes queued notes a bounded amount of text per write", async () => {
  const { store, database } = await fixture()
  for (let i = 0; i < 12; i++) await store.notes.addNote({ text: `${i} ${LONG.slice(0, 99990)}` })
  database.exec("INSERT OR IGNORE INTO note_index_pending (indexable_type, id) SELECT 'note', id FROM notes")
  const pending = () =>
    Number(database.prepare("SELECT count(*) AS n FROM note_index_pending WHERE indexable_type = 'note'").get()?.n)
  const { watched, steps } = perCommit(database, () => -pending())
  drainNoteIndex(watched, stemmerCache())
  expect(pending()).toBe(0)
  expect(steps.filter((step) => step > 0)).toEqual([11, 1])
})

const longComments = (database: CacheDatabase, accountId: number) => {
  for (let i = 0; i < 3; i++)
    database
      .prepare(
        "INSERT INTO tracker_items (account_id, kind, external_id, title, title_folded, body, normalized_text, data, synced_at) VALUES (?, 'comment', ?, '', '', ?, '', '{}', 1)",
      )
      .run(accountId, `comment-${i}`, LONG)
}

it("cuts tracker comments of an older cut again a bounded amount per write, then marks the store cut", async () => {
  const { database, accountId } = await fixture()
  longComments(database, accountId)
  expect(refreshTrackerChunks(database, 1)).toMatchObject({ added: 3 })
  database.exec("DELETE FROM store_settings WHERE key = 'tracker_chunks_cut'")
  const recut = () =>
    Number(
      database
        .prepare(
          "SELECT count(DISTINCT chunkable_id) AS n FROM chunks WHERE chunkable_type = 'tracker_item' AND created_at = 2",
        )
        .get()?.n,
    )
  database.exec("UPDATE chunks SET content_hash = 'stale' WHERE chunkable_type = 'tracker_item'")
  const { watched, steps } = perCommit(database, recut)
  refreshTrackerChunks(watched, 2)
  expect(recut()).toBe(3)
  expect(Math.max(...steps)).toBe(1)
  expect(
    database
      .prepare("SELECT key FROM store_settings WHERE key IN ('tracker_chunks_cut', 'tracker_chunks_recut_after')")
      .all(),
  ).toEqual([{ key: "tracker_chunks_cut" }])
})

it("stops a backfill at its deadline and says rows are left", async () => {
  const { database, accountId } = await fixture()
  longComments(database, accountId)
  const chunked = chunkedOf(database, "tracker_item")
  expect(refreshTrackerChunks(database, 1, () => chunked() >= 1)).toMatchObject({ added: 1, left: true })
  expect(refreshTrackerChunks(database, 1)).toMatchObject({ added: 2, left: false })
})

it.each([
  ["content_post", refreshContentChunks],
  ["tracker_item", refreshTrackerChunks],
  ["crm_activity", refreshCrmActivityChunks],
] as const)("cuts %s chunks a bounded amount of text per write", async (type, refresh) => {
  const { database, accountId } = await fixture()
  for (let i = 0; i < 3; i++) {
    database
      .prepare(
        "INSERT INTO content_posts (account_id, external_id, type, title, title_folded, body, content_hash, status, normalized_text, data, synced_at) VALUES (?, ?, 'post', 'Plan', 'plan', ?, ?, 'published', '', '{}', 1)",
      )
      .run(accountId, `post-${i}`, LONG, `hash-${i}`)
    database
      .prepare(
        "INSERT INTO tracker_items (account_id, kind, external_id, title, title_folded, body, normalized_text, data, synced_at) VALUES (?, 'issue', ?, 'Plan', 'plan', ?, '', '{}', 1)",
      )
      .run(accountId, `issue-${i}`, LONG)
    database
      .prepare(
        "INSERT INTO records (account_id, type, external_id, fields, fingerprint, batch_id, created_at, updated_at) VALUES (?, 'crm.activity', ?, ?, ?, 'b', 1, 1)",
      )
      .run(accountId, `activity-${i}`, JSON.stringify({ subject: "Plan", body: LONG }), `print-${i}`)
  }
  database.prepare("DELETE FROM chunks WHERE chunkable_type = ?").run(type)
  const chunked = chunkedOf(database, type)
  const { watched, steps } = perCommit(database, chunked)
  expect(refresh(watched, 1)).toMatchObject({ added: 3, left: false })
  expect(chunked()).toBe(3)
  expect(Math.max(...steps)).toBe(1)
})
