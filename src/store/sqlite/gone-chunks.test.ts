import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import type { Message } from "../../domain/models.js"
import type { CacheDatabase } from "../driver.js"
import { openCache } from "../open.js"
import { openStore } from "../store.js"
import { dropGoneChunks } from "./gone-chunks.js"
import { watchWrites } from "./transaction.js"

const account = { provider: "example", account: "invented-gone" }
const LIVE = "EXISTS (SELECT 1 FROM messages m WHERE m.id = k.chunkable_id AND m.deleted_at IS NULL)"

const messageOf = (n: number): Message => ({
  id: `m${n}`,
  chatId: "room",
  senderId: null,
  senderName: null,
  timestamp: new Date(Date.UTC(2026, 0, 1) + n * 60_000).toISOString(),
  editedAt: null,
  text: `Invented message ${n}`,
  outgoing: false,
  attachments: [],
  replyTo: null,
  forwardedFrom: null,
  reactions: null,
})

const opened: { close(): unknown }[] = []
afterEach(async () => {
  for (const handle of opened.splice(0)) await handle.close()
})

const fixture = async (count: number) => {
  const path = join(mkdtempSync(join(tmpdir(), "gone-chunks-")), "store.db")
  const store = await openStore({ path, now: () => 1000 })
  opened.push(store)
  await store.accounts.saveAccount(account, { name: "Invented" })
  await store.messages.saveMessages(
    account,
    "room",
    Array.from({ length: count }, (_, n) => messageOf(n)),
    { via: "fixture" },
  )
  const page = await store.vectors.messagesToEmbed(account, { model: "invented-model", after: 0, limit: count })
  await store.vectors.saveMessageVectors(
    account,
    "invented-model",
    2,
    page.map(({ messagePk }) => ({
      messagePk,
      hash: `invented-hash-${messagePk}`,
      length: 10,
      occurredAt: 1000,
      vector: new Float32Array([1, 0]),
    })),
  )
  const database = await openCache(path)
  opened.push(database)
  return { store, database }
}

const chunks = (database: CacheDatabase) =>
  Number(database.prepare("SELECT count(*) AS n FROM chunks WHERE chunkable_type = 'message'").get()?.n)

/** The first `count` messages, deleted but with their chunks left for the sweep. */
const deletedByAnOlderVersion = (database: CacheDatabase, count: number) =>
  database.prepare("UPDATE messages SET deleted_at = 1, text = '' WHERE id <= ?").run(count)

it("drops the gone chunks over several pages, a write per page, with their vectors", async () => {
  const { database } = await fixture(30)
  deletedByAnOlderVersion(database, 20)
  const writes: number[] = []
  const unwatch = watchWrites(({ rows }) => writes.push(rows))
  const dropped = dropGoneChunks(database, { type: "message", live: LIVE, scanPage: 7 })
  unwatch()
  expect(dropped).toBe(20)
  expect(chunks(database)).toBe(10)
  expect(writes.length).toBe(3)
  expect(
    Number(
      database
        .prepare(
          "SELECT count(*) AS n FROM embeddings WHERE NOT EXISTS (SELECT 1 FROM chunks k WHERE k.content_hash = embeddings.content_hash)",
        )
        .get()?.n,
    ),
  ).toBe(0)
})

it("keeps the chunk of a message that came back between the read and the write", async () => {
  const { database } = await fixture(3)
  deletedByAnOlderVersion(database, 2)
  const back: CacheDatabase = {
    exec: (sql) => database.exec(sql),
    prepare(sql) {
      const statement = database.prepare(sql)
      if (!sql.trimStart().startsWith("SELECT k.id")) return statement
      return {
        ...statement,
        run: (...parameters) => statement.run(...parameters),
        get: (...parameters) => statement.get(...parameters),
        all(...parameters) {
          const rows = statement.all(...parameters)
          database.exec("UPDATE messages SET deleted_at = NULL WHERE external_id = 'm1'")
          return rows
        },
      }
    },
    close: () => database.close(),
  }
  expect(dropGoneChunks(back, { type: "message", live: LIVE })).toBe(1)
  expect(chunks(database)).toBe(2)
})
