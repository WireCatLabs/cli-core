import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { rollBackTo } from "../testing/older-store.js"
import { openCache } from "./open.js"
import { nearestMessages } from "./sqlite/message-chunks.js"
import type { StoreContext } from "./sqlite/open.js"
import { openStoreContext } from "./sqlite/open-store.js"
import {
  createRedoTrigger,
  dropModelVectors,
  fillVectorIndexes,
  RESCORE_DEPTH,
  vectorIndexCounts,
  vectorIndexOf,
} from "./sqlite/vector-index.js"
import { saveVectors } from "./sqlite/vectors.js"

const opened: StoreContext[] = []
afterEach(() => {
  for (const context of opened.splice(0)) context.database.close()
})

const storePath = () => join(mkdtempSync(join(tmpdir(), "int8-vector-index-")), "wirecat.db")

const open = async (path = storePath()) => {
  const context = await openStoreContext({ path, now: () => 1000 })
  opened.push(context)
  return context
}

const random = (seed: number) => () => {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
  return seed / 2_147_483_648 - 0.5
}

/** Unit vectors around a few centres, as texts on a few topics are: their nearest neighbours are close together. */
const topics = (dims: number, seed: number) => {
  const next = random(seed)
  const unit = (vector: Float32Array) => {
    let sum = 0
    for (const value of vector) sum += value * value
    return vector.map((value) => value / Math.sqrt(sum))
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
  return { account, chat }
}

/** The index's answer, then the scan's: an int8 index still being filled is not searched. */
const bothWays = async <T>(context: StoreContext, search: () => Promise<T>) => {
  const indexed = await search()
  context.database.prepare("UPDATE vector_indexes SET building = ''").run()
  const scanned = await search()
  context.database.prepare("UPDATE vector_indexes SET building = NULL").run()
  return { indexed, scanned }
}

const inStep = (context: StoreContext) => {
  for (const { missing, extra, indexed, expected } of vectorIndexCounts(context.database)) {
    expect({ missing, extra }).toEqual({ missing: 0, extra: 0 })
    expect(indexed).toBe(expected)
  }
}

const tableNames = (context: StoreContext, glob: string) =>
  context.database
    .prepare("SELECT name FROM sqlite_master WHERE name GLOB ? ORDER BY name")
    .all(glob)
    .map(({ name }) => String(name))

describe("the int8 vector index", () => {
  // The widths of the models WireCat runs: e5-small, EmbeddingGemma, e5-large, OpenAI small and large.
  for (const dims of [384, 768, 1024, 1536, 3072])
    it(`keeps the scan's nearest ten past the rescore depth at ${dims} dimensions`, async () => {
      const context = await open()
      const model = `local:invented:${dims}`
      const vector = topics(dims, dims)
      const { account } = messages(context, model, dims, 1_500, vector)
      expect(vectorIndexOf(context.database, model)).toMatchObject({ format: "int8", ready: true })
      let kept = 0
      const queries = 15
      for (let n = 0; n < queries; n++) {
        const query = vector()
        const { indexed, scanned } = await bothWays(context, () =>
          nearestMessages(context, account, { model, limit: 10, query }),
        )
        const exact = new Set(scanned.map(({ messageId }) => messageId))
        kept += indexed.filter(({ messageId }) => exact.has(messageId)).length
      }
      // cli-testing `performance/search/int8-vector-index` measures it on up to 100,000 vectors.
      expect(kept / (queries * 10)).toBeGreaterThanOrEqual(0.99)
    })

  it("**stays in step with every write**, and answers what the scan answers in a partition within the depth", async () => {
    const context = await open()
    const model = "local:invented:16"
    const vector = topics(16, 3)
    const { account } = messages(context, model, 16, RESCORE_DEPTH - 50, vector)
    const { database } = context
    database.prepare("DELETE FROM embeddings WHERE content_hash = 'h5'").run()
    database.prepare("UPDATE messages SET deleted_at = 9 WHERE external_id = 'm8'").run()
    database.prepare("UPDATE chunks SET content_hash = 'h1' WHERE content_hash = 'h9'").run()
    const query = vector()
    const { indexed, scanned } = await bothWays(context, () =>
      nearestMessages(context, account, { model, limit: 20, query }),
    )
    expect(indexed).toEqual(scanned)
    expect(indexed).toHaveLength(20)
    inStep(context)
    expect(database.prepare("SELECT count(*) AS n FROM vector_index_1").get()?.n).toBe(0)
  })
})

/** A store whose index a build before version 95 made: float, full, with its trigger; no int8 table yet. */
const floatStore = async (count: number) => {
  const path = storePath()
  const first = await openStoreContext({ path, now: () => 1000 })
  const model = "local:invented:16"
  const vector = topics(16, 5)
  const { account } = messages(first, model, 16, count, vector)
  first.database.close()
  const old = await openCache(path)
  rollBackTo(old, 94)
  old.exec(`DROP TABLE vector_index_int8_1; UPDATE vector_indexes SET ready = 1;`)
  createRedoTrigger(old, "vector_index_1", model, 16)
  old.exec("INSERT INTO vector_index_redo (chunk_id) SELECT id FROM chunks; DELETE FROM vector_index_redo")
  old.close()
  return { path, model, account, vector }
}

describe("store version 95", () => {
  it("**turns a float index into an int8 one across opens**, searching the float one meanwhile", async () => {
    const { path, model, account, vector } = await floatStore(3_000)
    const context = await open(path)
    const { database } = context
    // The open's own fill may have finished within its budget; start over with small steps to watch the change.
    database.exec(
      "UPDATE vector_indexes SET format = 'float', ready = 1, building = ''; DELETE FROM vector_index_int8_1",
    )
    createRedoTrigger(database, "vector_index_1", model, 16)
    database.exec(`DELETE FROM vector_index_1;
      INSERT INTO vector_index_redo (model, chunk_id) SELECT '${model}', id FROM chunks; DELETE FROM vector_index_redo;
      DELETE FROM vector_index_int8_1`)
    expect(vectorIndexOf(database, model)).toMatchObject({ format: "float", ready: true })
    expect(fillVectorIndexes(database, { batch: 500, budgetMs: 0 })).toEqual([model])
    const row = () => database.prepare("SELECT format, ready, building FROM vector_indexes").get()
    expect(row()).toMatchObject({ format: "float", ready: 1 })
    expect(row()?.building).not.toBe("")
    // A write while it fills reaches both tables.
    database.prepare("DELETE FROM chunks WHERE content_hash = 'h7'").run()
    const query = vector()
    const before = await nearestMessages(context, account, { model, limit: 10, query })
    fillVectorIndexes(database, { batch: 500 })
    expect(row()).toEqual({ format: "int8", ready: 2, building: null })
    expect(database.prepare("SELECT count(*) AS n FROM vector_index_1").get()?.n).toBe(0)
    expect(tableNames(context, "vector_index_1_redo")).toEqual([])
    inStep(context)
    expect(vectorIndexCounts(database)[0]?.indexed).toBe(2_999)
    expect(await nearestMessages(context, account, { model, limit: 10, query })).toEqual(before)
  })

  it("lets a build before 95 scan, write and check a migrated store", async () => {
    const { path, model, account, vector } = await floatStore(300)
    ;(await open(path)).database.close()
    opened.length = 0
    const old = await openCache(path)
    // What such a build reads: a row it neither searches (ready is not 1) nor fills (not 0), an empty float table.
    expect(old.prepare("SELECT ready FROM vector_indexes").get()?.ready).toBe(2)
    expect(old.prepare("SELECT count(*) AS n FROM vector_index_1").get()?.n).toBe(0)
    // Its writes still run the int8 table's triggers.
    old.exec(
      "UPDATE messages SET deleted_at = 9 WHERE external_id = 'm3'; DELETE FROM chunks WHERE content_hash = 'h4'",
    )
    old.close()
    const context = await open(path)
    inStep(context)
    const query = vector()
    const { indexed, scanned } = await bothWays(context, () =>
      nearestMessages(context, account, { model, limit: 10, query }),
    )
    expect(indexed).toEqual(scanned)
  })

  it("**survives `store recover` and a model drop of a build before 95**, and builds the int8 index again", async () => {
    const { path, model, account, vector } = await floatStore(300)
    ;(await open(path)).database.close()
    opened.length = 0
    const old = await openCache(path)
    // cli-core 3.20's `rebuildDerived`, as it stands in `store recover`.
    for (const { name } of old
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB 'vector_index_[0-9]*' AND sql LIKE 'CREATE VIRTUAL%'",
      )
      .all()) {
      old.exec(`DROP TRIGGER IF EXISTS "${String(name)}_redo"`)
      old.exec(`DROP TABLE "${String(name)}"`)
      old.prepare("DELETE FROM vector_indexes WHERE id = ?").run(Number(String(name).replace("vector_index_", "")))
    }
    // Its fill then makes a float index again, under the same id.
    old.exec(`INSERT INTO vector_indexes (id, model, dims, ready, filled_through) VALUES (1, '${model}', 16, 1, '')`)
    old.exec(`CREATE VIRTUAL TABLE vector_index_1 USING vec0(kind text partition key, account integer partition key,
      chat integer, occurred_at integer, embedding float[16] distance_metric=cosine, +hash text)`)
    createRedoTrigger(old, "vector_index_1", model, 16)
    old.exec("INSERT INTO vector_index_redo (chunk_id) SELECT id FROM chunks; DELETE FROM vector_index_redo")
    // Writes after it: the int8 table it left has no row of its own any more, so its triggers stand still.
    old.exec(
      "DELETE FROM chunks WHERE content_hash = 'h2'; UPDATE chunks SET content_hash = 'h1' WHERE content_hash = 'h3'",
    )
    old.exec("INSERT INTO vector_index_redo (chunk_id) SELECT id FROM chunks; DELETE FROM vector_index_redo")
    old.close()

    const context = await open(path)
    expect(vectorIndexOf(context.database, model)).toMatchObject({ format: "int8", ready: true })
    inStep(context)
    const query = vector()
    const { indexed, scanned } = await bothWays(context, () =>
      nearestMessages(context, account, { model, limit: 10, query }),
    )
    expect(indexed).toEqual(scanned)

    // cli-core 3.20's `dropModelVectors`: the float table and its row, then the vectors.
    const { database } = context
    database.exec("DROP TRIGGER IF EXISTS vector_index_1_redo; DROP TABLE IF EXISTS vector_index_1")
    database.prepare("DELETE FROM vector_indexes WHERE model = ?").run(model)
    database.prepare("DELETE FROM embeddings WHERE model = ?").run(model)
    database.exec("INSERT INTO vector_index_redo (chunk_id) SELECT id FROM chunks; DELETE FROM vector_index_redo")
    saveVectors(context, model, 16, [{ hash: "h1", vector: vector() }])
    database.exec("INSERT INTO vector_index_redo (chunk_id) SELECT id FROM chunks; DELETE FROM vector_index_redo")
    fillVectorIndexes(database)
    expect(tableNames(context, "vector_index_int8_[0-9]")).toEqual(["vector_index_int8_1"])
    inStep(context)
  })

  it("drops every table and trigger of a model with its vectors", async () => {
    const context = await open()
    messages(context, "local:invented:16", 16, 20, topics(16, 9))
    expect(dropModelVectors(context.database, "local:invented:16")).toBe(20)
    expect(tableNames(context, "vector_index_[0-9i]*")).toEqual([])
  })
})
