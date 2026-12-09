import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { rollBackTo } from "../testing/older-store.js"
import { openCache } from "./open.js"
import type { StoreContext } from "./sqlite/open.js"
import { openStoreContext } from "./sqlite/open-store.js"
import { vectorIndexCounts, vectorIndexOf } from "./sqlite/vector-index.js"
import { saveVectors } from "./sqlite/vectors.js"

const MODEL = "local:invented:16"
const opened: StoreContext[] = []
afterEach(() => {
  for (const context of opened.splice(0)) context.database.close()
})

it("turns a version 90 store's float index into a bit one at open, and empties the float table", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "version-91-")), "store.db")
  const first = await openStoreContext({ path })
  const { database } = first
  const id = (sql: string, ...values: (string | number)[]) => Number(database.prepare(sql).get(...values)?.id)
  const account = id(
    "INSERT INTO accounts (provider, external_id, created_at, updated_at) VALUES ('example', 'a', 1, 1) RETURNING id",
  )
  const chat = id(
    `INSERT INTO chats (account_id, external_id, kind, searchable, created_at, updated_at)
      VALUES (?, 'c', 'group', 1, 1, 1) RETURNING id`,
    account,
  )
  const vectors = Array.from({ length: 40 }, (_, n) => {
    const message = id(
      `INSERT INTO messages (chat_id, account_id, external_id, sent_at, text, source, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'x', 'fixture', 1, 1) RETURNING id`,
      chat,
      account,
      `m${n}`,
      n,
    )
    database
      .prepare(
        `INSERT INTO chunks (chunkable_type, chunkable_id, position, start_offset, end_offset, content_hash, account_id,
          occurred_at, created_at, updated_at) VALUES ('message', ?, 0, 0, 1, ?, ?, ?, 1, 1)`,
      )
      .run(message, `h${n}`, account, n)
    return { hash: `h${n}`, vector: Float32Array.from({ length: 16 }, (_, d) => Math.sin(n * 7 + d)) }
  })
  saveVectors(first, MODEL, 16, vectors)
  database.close()

  const old = await openCache(path)
  rollBackTo(old, 91)
  // The index as version 90 kept it: a full float table, searched because its ready is 1.
  old.exec(`DROP TRIGGER vector_index_1_bit_undo; DROP TRIGGER vector_index_1_bit_redo; DROP TABLE vector_index_1_bit;
    UPDATE vector_indexes SET ready = 1;
    INSERT INTO vector_index_1 (rowid, kind, account, chat, occurred_at, embedding, hash)
      SELECT k.id, k.chunkable_type, k.account_id, m.chat_id, m.sent_at, v.vector, k.content_hash FROM chunks k
      JOIN messages m ON m.id = k.chunkable_id JOIN embeddings v ON v.content_hash = k.content_hash`)
  expect(old.prepare("SELECT 1 FROM pragma_table_info('vector_indexes') WHERE name = 'format'").get()).toBe(undefined)
  old.close()

  const context = await openStoreContext({ path })
  opened.push(context)
  expect(vectorIndexOf(context.database, MODEL)).toMatchObject({ format: "bit", ready: true })
  expect(context.database.prepare("SELECT ready, building FROM vector_indexes").get()).toEqual({
    ready: 2,
    building: null,
  })
  expect(context.database.prepare("SELECT count(*) AS n FROM vector_index_1").get()?.n).toBe(0)
  expect(vectorIndexCounts(context.database)).toMatchObject([{ indexed: 40, expected: 40, missing: 0, extra: 0 }])
})
