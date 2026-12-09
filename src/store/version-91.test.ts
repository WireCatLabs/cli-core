import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { rollBackTo } from "../testing/older-store.js"
import type { StoreContext } from "./sqlite/open.js"
import { openStoreContext } from "./sqlite/open-store.js"
import { vectorIndexOf } from "./sqlite/vector-index.js"
import { saveVectors } from "./sqlite/vectors.js"

const DIMS = 4
const MODELS = ["local:first:4", "local:second:4"]
const vector = () => Float32Array.from([1, 0, 0, 0])

const opened: StoreContext[] = []
afterEach(() => {
  for (const context of opened.splice(0)) context.database.close()
})

const open = async (path: string) => {
  const context = await openStoreContext({ path, now: () => 1000 })
  opened.push(context)
  return context
}

const id = (context: StoreContext, sql: string, ...values: (string | number)[]) =>
  Number(context.database.prepare(sql).get(...values)?.id)

const indexed = (context: StoreContext, model: string, chunk: number): boolean =>
  context.database
    .prepare(`SELECT 1 FROM ${vectorIndexOf(context.database, model)?.table} WHERE rowid = ?`)
    .get(chunk) !== undefined

it("re-derives only the changed model's index rows, on a store whose indexes a version 90 build made", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "version-91-")), "store.db")
  const first = await open(path)
  const account = id(
    first,
    "INSERT INTO accounts (provider, external_id, created_at, updated_at) VALUES ('example', 'a', 1, 1) RETURNING id",
  )
  const chat = id(
    first,
    `INSERT INTO chats (account_id, external_id, kind, created_at, updated_at) VALUES (?, 'c', 'group', 1, 1)
      RETURNING id`,
    account,
  )
  const message = id(
    first,
    `INSERT INTO messages (chat_id, account_id, external_id, sent_at, text, source, created_at, updated_at)
      VALUES (?, ?, 'm', 10, 'x', 'fixture', 1, 1) RETURNING id`,
    chat,
    account,
  )
  const chunk = id(
    first,
    `INSERT INTO chunks (chunkable_type, chunkable_id, position, start_offset, end_offset, content_hash, account_id,
      occurred_at, created_at, updated_at) VALUES ('message', ?, 0, 0, 1, 'h', ?, 10, 1, 1) RETURNING id`,
    message,
    account,
  )
  for (const model of MODELS) saveVectors(first, model, DIMS, [{ hash: "h", vector: vector() }])
  rollBackTo(first.database, 91)
  expect(
    first.database.prepare("SELECT 1 FROM pragma_table_info('vector_index_redo') WHERE name = 'model'").get(),
  ).toBe(undefined)
  first.database.close()
  opened.splice(0)

  const store = await open(path)
  const [changed, other] = MODELS as [string, string]
  store.database.prepare(`DELETE FROM ${vectorIndexOf(store.database, other)?.table} WHERE rowid = ?`).run(chunk)
  store.database.prepare("DELETE FROM embeddings WHERE model = ?").run(changed)
  expect(indexed(store, changed, chunk)).toBe(false)
  saveVectors(store, changed, DIMS, [{ hash: "h", vector: vector() }])

  expect(indexed(store, changed, chunk)).toBe(true)
  expect(indexed(store, other, chunk)).toBe(false)
  store.database.prepare("UPDATE chunks SET occurred_at = 11 WHERE id = ?").run(chunk)
  expect(indexed(store, other, chunk)).toBe(true)
})
