import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { nearestMessages } from "./sqlite/message-chunks.js"
import type { StoreContext } from "./sqlite/open.js"
import { openStoreContext } from "./sqlite/open-store.js"
import { fillVectorIndexes, RESCORE_DEPTH, vectorIndexCounts, vectorIndexOf } from "./sqlite/vector-index.js"
import { saveVectors } from "./sqlite/vectors.js"

const opened: StoreContext[] = []
afterEach(() => {
  for (const context of opened.splice(0)) context.database.close()
})

const open = async () => {
  const path = join(mkdtempSync(join(tmpdir(), "bit-vector-index-")), "wirecat.db")
  const context = await openStoreContext({ path, now: () => 1000 })
  opened.push(context)
  return context
}

const random = (seed: number) => () => {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
  return seed / 2_147_483_648 - 0.5
}

/** Unit vectors around a few centres, as texts on a few topics are. */
const topics = (dims: number, seed: number) => {
  const next = random(seed)
  const unit = (vector: Float32Array) => {
    const length = Math.hypot(...vector)
    return vector.map((value) => value / length)
  }
  const centres = Array.from({ length: 8 }, () => unit(Float32Array.from({ length: dims }, next)))
  return () => {
    const centre = centres[Math.floor((next() + 0.5) * centres.length)] as Float32Array
    return unit(centre.map((value) => value + next() * 0.15))
  }
}

/** `count` messages of one chat, each with a vector of its own, in one account. */
const messages = (context: StoreContext, model: string, dims: number, count: number, vector: () => Float32Array) => {
  const { database } = context
  const id = (sql: string, ...values: (string | number)[]) => Number(database.prepare(sql).get(...values)?.id)
  database.exec("BEGIN")
  const account = id(
    "INSERT INTO accounts (provider, external_id, created_at, updated_at) VALUES ('example', 'a', 1, 1) RETURNING id",
  )
  const chat = id(
    `INSERT INTO chats (account_id, external_id, kind, searchable, created_at, updated_at)
      VALUES (?, 'c', 'group', 1, 1, 1) RETURNING id`,
    account,
  )
  const vectors: { hash: string; vector: Float32Array }[] = []
  for (let n = 0; n < count; n++) {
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
    vectors.push({ hash: `h${n}`, vector: vector() })
  }
  saveVectors(context, model, dims, vectors)
  database.exec("COMMIT")
  return account
}

/** The index's answer, then the scan's: a bit index still being filled is not searched. */
const bothWays = <T>(context: StoreContext, search: () => T) => {
  const indexed = search()
  context.database.prepare("UPDATE vector_indexes SET building = ''").run()
  const scanned = search()
  context.database.prepare("UPDATE vector_indexes SET building = NULL").run()
  return { indexed, scanned }
}

const inStep = (context: StoreContext) => {
  for (const { missing, extra, indexed, expected } of vectorIndexCounts(context.database)) {
    expect(missing + extra).toBe(0)
    expect(indexed).toBe(expected)
  }
}

describe("the bit vector index", () => {
  it("**answers what the scan answers** in a partition no larger than the rescore depth, writes included", async () => {
    const context = await open()
    const vector = topics(16, 3)
    const account = messages(context, "local:invented:16", 16, RESCORE_DEPTH - 50, vector)
    expect(vectorIndexOf(context.database, "local:invented:16")).toMatchObject({ format: "bit", ready: true })
    const { database } = context
    database.prepare("DELETE FROM embeddings WHERE content_hash = 'h5'").run()
    database.prepare("UPDATE messages SET deleted_at = 9 WHERE external_id = 'm8'").run()
    const query = vector()
    const { indexed, scanned } = bothWays(context, () =>
      nearestMessages(context, account, { model: "local:invented:16", limit: 20, query }),
    )
    expect(indexed).toEqual(scanned)
    expect(indexed).toHaveLength(20)
    inStep(context)
  })

  it("keeps nearly all of the scan's nearest ten at 768 dimensions in a partition past the rescore depth", async () => {
    const context = await open()
    const vector = topics(768, 11)
    const account = messages(context, "local:invented:768", 768, 3_000, vector)
    let kept = 0
    const queries = 20
    for (let n = 0; n < queries; n++) {
      const query = vector()
      const { indexed, scanned } = bothWays(context, () =>
        nearestMessages(context, account, { model: "local:invented:768", limit: 10, query }),
      )
      const exact = new Set(scanned.map(({ messageId }) => messageId))
      kept += indexed.filter(({ messageId }) => exact.has(messageId)).length
    }
    expect(kept / (queries * 10)).toBeGreaterThanOrEqual(0.95)
  })
})

describe("a store whose float index a build before version 91 made", () => {
  const MODEL = "local:invented:16"
  /** The float index as version 90 left it: its row, its table filled from the vectors, and its trigger. */
  const olderIndex = (context: StoreContext, ready: 0 | 1) => {
    const { database } = context
    database.exec(`DROP TRIGGER vector_index_1_bit_undo; DROP TRIGGER vector_index_1_bit_redo;
      DROP TABLE vector_index_1_bit; DROP TABLE vector_index_1; DELETE FROM vector_indexes`)
    database
      .prepare("INSERT INTO vector_indexes (id, model, dims, ready, filled_through) VALUES (1, ?, 16, ?, '')")
      .run(MODEL, ready)
    database.exec(`CREATE VIRTUAL TABLE vector_index_1 USING vec0(kind text partition key,
      account integer partition key, chat integer, occurred_at integer, embedding float[16] distance_metric=cosine,
      +hash text)`)
    if (ready === 1)
      database.exec(`INSERT INTO vector_index_1 (rowid, kind, account, chat, occurred_at, embedding, hash)
        SELECT k.id, k.chunkable_type, k.account_id, m.chat_id, m.sent_at, v.vector, k.content_hash FROM chunks k
        JOIN messages m ON m.id = k.chunkable_id JOIN embeddings v ON v.model = '${MODEL}'
        AND v.content_hash = k.content_hash`)
  }
  const row = (context: StoreContext) =>
    context.database.prepare("SELECT ready, format, building FROM vector_indexes WHERE id = 1").get()

  it("**serves by the float index while the bit one fills, then drops it**", async () => {
    const context = await open()
    const account = messages(context, MODEL, 16, 300, topics(16, 5))
    olderIndex(context, 1)
    fillVectorIndexes(context.database, { budgetMs: 0 })
    expect(row(context)).toMatchObject({ ready: 1, format: "float", building: "" })
    expect(vectorIndexOf(context.database, MODEL)).toMatchObject({ format: "float", ready: true })
    fillVectorIndexes(context.database, { batch: 100 })
    expect(row(context)).toMatchObject({ ready: 2, format: "bit", building: null })
    expect(context.database.prepare("SELECT count(*) AS n FROM vector_index_1").get()?.n).toBe(0)
    const query = topics(16, 5)()
    const { indexed, scanned } = bothWays(context, () =>
      nearestMessages(context, account, { model: MODEL, limit: 10, query }),
    )
    expect(indexed).toEqual(scanned)
    inStep(context)
  })

  it("gives up a float index not yet full at once, so an older build neither searches nor fills it", async () => {
    const context = await open()
    messages(context, MODEL, 16, 50, topics(16, 7))
    olderIndex(context, 0)
    fillVectorIndexes(context.database, { budgetMs: 0 })
    // An older build searches a row whose ready is 1 and fills one whose ready is 0.
    expect(row(context)).toMatchObject({ ready: 2, format: "bit", building: "" })
    expect(context.database.prepare("SELECT count(*) AS n FROM vector_index_1").get()?.n).toBe(0)
    fillVectorIndexes(context.database)
    expect(vectorIndexOf(context.database, MODEL)).toMatchObject({ format: "bit", ready: true })
    inStep(context)
  })

  it("drops a bit index whose row an older build dropped with the model's vectors", async () => {
    const context = await open()
    messages(context, MODEL, 16, 20, topics(16, 9))
    // What dropModelVectors of version 90 runs.
    context.database.exec(`DROP TRIGGER IF EXISTS vector_index_1_redo; DROP TABLE IF EXISTS vector_index_1;
      DELETE FROM vector_indexes WHERE model = '${MODEL}'; DELETE FROM embeddings WHERE model = '${MODEL}'`)
    fillVectorIndexes(context.database)
    const left = context.database.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'vector_index_1_bit%'").all()
    expect(left).toEqual([])
  })
})
