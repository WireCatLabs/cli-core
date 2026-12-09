import { CliError } from "@wirecat/cli-base"
import type { CacheDatabase } from "../driver.js"
import { writeBatch } from "./transaction.js"

/**
 * One sqlite-vec `vec0` table per embedding model, a row per chunk that has a vector of that model: rowid is
 * `chunks.id`. The static triggers of store version 34 push every changed chunk id through `vector_index_redo`, and
 * each model's own trigger re-derives that chunk's row, so every writer — the store's functions, the schema's own
 * delete triggers, a raw `DELETE` — keeps the index in step inside its own transaction.
 *
 * `kind` and `account` are partition keys, `occurred_at` and `chat` metadata: the filters a KNN query applies before
 * it ranks. `account`, `chat` and `occurred_at` are the columns each kind's scan filters on, so the index never
 * leaves out a row the scan would keep; filters it cannot express are checked on the candidates after.
 *
 * Since store version 91 the index holds one sign bit per dimension (`bit`, 96 bytes for 768 dimensions instead of
 * 3,072): `embeddings` already holds every full vector, and `survivors` scores the candidates by those.
 */
const source = (model: string, dims: number, format: Format) => `SELECT k.id, k.chunkable_type,
    coalesce(CASE k.chunkable_type
      WHEN 'image' THEN (SELECT ch.account_id FROM attachments a JOIN messages m ON m.id = a.attachable_id
        JOIN chats ch ON ch.id = m.chat_id WHERE a.id = k.chunkable_id AND a.attachable_type = 'message')
      WHEN 'conversation' THEN (SELECT ch.account_id FROM conversations c JOIN chats ch ON ch.id = c.chat_id
        WHERE c.id = k.chunkable_id)
      ELSE k.account_id END, 0),
    coalesce(CASE k.chunkable_type
      WHEN 'message' THEN (SELECT m.chat_id FROM messages m WHERE m.id = k.chunkable_id)
      WHEN 'image' THEN (SELECT m.chat_id FROM attachments a JOIN messages m ON m.id = a.attachable_id
        WHERE a.id = k.chunkable_id AND a.attachable_type = 'message')
      WHEN 'conversation' THEN (SELECT c.chat_id FROM conversations c WHERE c.id = k.chunkable_id) END, 0),
    coalesce(CASE k.chunkable_type
      WHEN 'message' THEN (SELECT m.sent_at FROM messages m WHERE m.id = k.chunkable_id)
      ELSE k.occurred_at END, 0),
    ${format === "bit" ? "vec_quantize_binary(v.vector)" : "v.vector"}, k.content_hash
  FROM chunks k JOIN embeddings v ON v.model = ${literal(model)} AND v.content_hash = k.content_hash
    AND length(v.vector) = ${dims * 4}`

/**
 * Every stored vector has length one, so the scan's dot product and the index's cosine rank alike. A model that
 * already gives unit vectors (e5, the API models) changes by float rounding only. A zero vector (a text the model
 * knows nothing of) stays zero and scores 0 both ways.
 */
export const unitVector = (vector: Float32Array): Float32Array => {
  let sum = 0
  for (const value of vector) sum += value * value
  const length = Math.sqrt(sum)
  if (!Number.isFinite(length))
    throw new CliError("validation_error", "a vector must have finite values", { reason: "store.vector-invalid" })
  return length === 0 ? vector : vector.map((value) => value / length)
}

const literal = (text: string) => `'${text.replaceAll("'", "''")}'`

const COLUMNS = "rowid, kind, account, chat, occurred_at, embedding, hash"

type Format = "float" | "bit"

export interface VectorIndex {
  table: string
  dims: number
  ready: boolean
  format: Format
}

const floatTable = (id: number) => `vector_index_${id}`
const bitTable = (id: number) => `vector_index_${id}_bit`

/**
 * `ready` of a row whose index is bit. Builds before version 91 search a row whose `ready` is 1 by a float query and
 * fill one whose `ready` is 0 with float vectors, both refused by a bit index; any other value, they scan.
 */
const BIT_ROW = 2

interface IndexRow {
  id: number
  model: string
  dims: number
  ready: number
  filledThrough: string
  format: Format
  building: string | null
}

const ROW = "SELECT id, model, dims, ready, filled_through, format, building FROM vector_indexes"
const rowOf = (raw: Record<string, unknown>): IndexRow => ({
  id: Number(raw.id),
  model: String(raw.model),
  dims: Number(raw.dims),
  ready: Number(raw.ready),
  filledThrough: String(raw.filled_through),
  format: raw.format === "bit" ? "bit" : "float",
  building: raw.building === null ? null : String(raw.building),
})

export const vectorIndexOf = (database: CacheDatabase, model: string): VectorIndex | undefined => {
  const raw = database.prepare(`${ROW} WHERE model = ?`).get(model)
  if (!raw) return undefined
  const row = rowOf(raw)
  return row.format === "bit"
    ? { table: bitTable(row.id), dims: row.dims, ready: row.building === null, format: "bit" }
    : { table: floatTable(row.id), dims: row.dims, ready: row.ready === 1, format: "float" }
}

const createTable = (database: CacheDatabase, table: string, embedding: string) =>
  database.exec(`CREATE VIRTUAL TABLE ${table} USING vec0(kind text partition key, account integer partition key,
    chat integer, occurred_at integer, embedding ${embedding}, +hash text)`)

/**
 * Empty, with no trigger: `store check` of a build before version 91 reads `vector_index_<id>` of every row, and its
 * row's `ready` (`BIT_ROW`) tells it nothing is there yet.
 */
const emptyFloatTable = (database: CacheDatabase, row: Pick<IndexRow, "id" | "dims">) => {
  dropTable(database, floatTable(row.id))
  createTable(database, floatTable(row.id), `float[${row.dims}] distance_metric=cosine`)
}

/** sqlite-vec packs a bit vector in whole bytes; every model WireCat runs has a width it divides. */
const holdsBits = (dims: number) => dims % 8 === 0

/** A float index of a model whose width no bit index takes: the true cosine, so its answer is exact. */
const startFloatTable = (database: CacheDatabase, row: Pick<IndexRow, "id" | "model" | "dims">) => {
  const table = floatTable(row.id)
  createTable(database, table, `float[${row.dims}] distance_metric=cosine`)
  database.exec(`CREATE TRIGGER ${table}_redo AFTER INSERT ON vector_index_redo BEGIN
    DELETE FROM ${table} WHERE rowid = new.chunk_id;
    INSERT INTO ${table} (${COLUMNS}) ${source(row.model, row.dims, "float")} WHERE k.id = new.chunk_id;
  END`)
}

const dropTable = (database: CacheDatabase, table: string) => {
  database.exec(`DROP TRIGGER IF EXISTS ${table}_undo`)
  database.exec(`DROP TRIGGER IF EXISTS ${table}_redo`)
  database.exec(`DROP TABLE IF EXISTS ${table}`)
}

/**
 * The bit index, empty, and its triggers: from now on every write keeps it in step while the fill catches up. The
 * delete has a trigger of its own: after a delete in the same trigger, sqlite-vec 0.1.9 read the bit vector inserted
 * next as float32 and refused it.
 */
const startBitTable = (database: CacheDatabase, row: Pick<IndexRow, "id" | "model" | "dims">) => {
  const table = bitTable(row.id)
  dropTable(database, table)
  createTable(database, table, `bit[${row.dims}]`)
  database.exec(`CREATE TRIGGER ${table}_undo BEFORE INSERT ON vector_index_redo BEGIN
    DELETE FROM ${table} WHERE rowid = new.chunk_id;
  END`)
  database.exec(`CREATE TRIGGER ${table}_redo AFTER INSERT ON vector_index_redo BEGIN
    INSERT INTO ${table} (${COLUMNS}) ${source(row.model, row.dims, "bit")} WHERE k.id = new.chunk_id;
  END`)
}

/**
 * The model's index, made on its first vector. A model that already has vectors (an older store) is filled by
 * `fillVectorIndexes` in short batches, and searched by scan until it is ready.
 */
export const ensureVectorIndex = (database: CacheDatabase, model: string, dims: number): void => {
  if (vectorIndexOf(database, model)) return
  const held = database.prepare("SELECT 1 FROM embeddings WHERE model = ? LIMIT 1").get(model) !== undefined
  if (!holdsBits(dims)) {
    const id = Number(
      database
        .prepare("INSERT INTO vector_indexes (model, dims, ready, filled_through) VALUES (?, ?, ?, '') RETURNING id")
        .get(model, dims, held ? 0 : 1)?.id,
    )
    startFloatTable(database, { id, model, dims })
    return
  }
  const id = Number(
    database
      .prepare(
        "INSERT INTO vector_indexes (model, dims, ready, filled_through, format, building) " +
          "VALUES (?, ?, ?, '', 'bit', ?) RETURNING id",
      )
      .get(model, dims, BIT_ROW, held ? "" : null)?.id,
  )
  emptyFloatTable(database, { id, dims })
  startBitTable(database, { id, model, dims })
}

/** The models with vectors and no index, by a walk of the primary key rather than a scan of every vector. */
const modelsWithoutIndex = (database: CacheDatabase) =>
  database
    .prepare(
      `WITH RECURSIVE m(model) AS (SELECT min(model) FROM embeddings
         UNION ALL SELECT (SELECT min(model) FROM embeddings WHERE model > m.model) FROM m WHERE m.model IS NOT NULL)
       SELECT m.model, (SELECT dims FROM embeddings WHERE model = m.model LIMIT 1) AS dims FROM m
       WHERE m.model IS NOT NULL AND NOT EXISTS (SELECT 1 FROM vector_indexes i WHERE i.model = m.model)`,
    )
    .all() as { model: string; dims: number }[]

/** A bit table whose row a build before version 91 dropped (`dropModelVectors` there knows only the float one). */
const dropOrphanBitTables = (database: CacheDatabase) => {
  const tables = database
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB 'vector_index_[0-9]*_bit' " +
        "AND sql LIKE 'CREATE VIRTUAL%'",
    )
    .all()
    .map(({ name }) => String(name))
  const kept = database.prepare(
    "SELECT 1 FROM vector_indexes WHERE id = ? AND (format = 'bit' OR building IS NOT NULL)",
  )
  for (const table of tables)
    if (!kept.get(Number.parseInt(table.slice("vector_index_".length), 10))) dropTable(database, table)
}

/**
 * A float index starts its bit twin, which the float one serves beside until it is full. One that was not full yet
 * serves nothing, so it gives way at once: its row stops older builds filling it.
 */
const startBitIndexes = (database: CacheDatabase) => {
  const rows = database.prepare(`${ROW} WHERE format = 'float' AND building IS NULL`).all().map(rowOf)
  for (const row of rows.filter(({ dims }) => holdsBits(dims)))
    writeBatch(database, () => {
      const now = database.prepare(`${ROW} WHERE id = ?`).get(row.id)
      if (!now || rowOf(now).format !== "float" || rowOf(now).building !== null) return
      startBitTable(database, row)
      if (row.ready === 1) database.prepare("UPDATE vector_indexes SET building = '' WHERE id = ?").run(row.id)
      else {
        emptyFloatTable(database, row)
        database
          .prepare("UPDATE vector_indexes SET format = 'bit', ready = ?, building = '' WHERE id = ?")
          .run(BIT_ROW, row.id)
      }
    })
}

/** Hashes per batch: a batch is one short write transaction, so other processes wait less than their timeout. */
const FILL_HASHES = 1_000

/** Where the fill of `format`'s table stands: the last hash it reached, or null once full. */
const reached = (row: IndexRow, format: Format) =>
  format === "bit" ? row.building : row.ready === 1 ? null : row.filledThrough

/** The fill's next step, and what it writes once the table holds every vector. */
const FILL = {
  bit: {
    save: "UPDATE vector_indexes SET building = ? WHERE id = ?",
    done: (database: CacheDatabase, row: IndexRow) => {
      if (row.format === "float") emptyFloatTable(database, row)
      database
        .prepare("UPDATE vector_indexes SET format = 'bit', ready = ?, building = NULL WHERE id = ?")
        .run(BIT_ROW, row.id)
    },
  },
  float: {
    save: "UPDATE vector_indexes SET filled_through = ? WHERE id = ?",
    done: (database: CacheDatabase, row: IndexRow) =>
      database.prepare("UPDATE vector_indexes SET ready = 1 WHERE id = ?").run(row.id),
  },
}

/** Hash pages into one table until it is full (true) or `until` passes (false). */
const fillTable = (database: CacheDatabase, start: IndexRow, format: Format, batch: number, until: number) => {
  const table = format === "bit" ? bitTable(start.id) : floatTable(start.id)
  const pageOf = "k.content_hash IN (SELECT value FROM json_each(?))"
  // Rows the triggers wrote meanwhile go and come back the same: an insert that reads its own vec0 table hands it the
  // bit vector without its type, which sqlite-vec 0.1.9 refuses.
  const clear = database.prepare(`DELETE FROM ${table} WHERE rowid IN (SELECT k.id FROM chunks k WHERE ${pageOf})`)
  const insert = database.prepare(
    `INSERT INTO ${table} (${COLUMNS}) ${source(start.model, start.dims, format)} WHERE ${pageOf}`,
  )
  const step = (page: string) => {
    clear.run(page)
    insert.run(page)
  }
  const hashes = database.prepare(
    "SELECT content_hash AS hash FROM embeddings WHERE model = ? AND content_hash > ? ORDER BY content_hash LIMIT ?",
  )
  let after = reached(start, format) ?? ""
  for (;;) {
    const done = writeBatch(database, () => {
      const raw = database.prepare(`${ROW} WHERE id = ?`).get(start.id)
      const row = raw && rowOf(raw)
      // Another process may be filling too: neither moves the other back, nor fills a table it finished.
      const theirs = row && reached(row, format)
      if (theirs === null || theirs === undefined) return true
      if (theirs > after) after = theirs
      const page = (hashes.all(start.model, after, batch) as { hash: string }[]).map(({ hash }) => hash)
      if (page.length > 0) step(JSON.stringify(page))
      after = page.at(-1) ?? after
      if (page.length < batch) FILL[format].done(database, row as IndexRow)
      else database.prepare(FILL[format].save).run(after, start.id)
      return page.length < batch
    })
    if (done) return true
    if (Date.now() >= until) return false
  }
}

/**
 * Indexes the vectors a store held before its index existed, in hash order from where the last batch stopped, until
 * `budgetMs` is spent; the next run goes on from there. Rows the triggers wrote meanwhile are skipped. A full bit
 * index replaces the float one. Returns the models it worked on.
 */
export const fillVectorIndexes = (
  database: CacheDatabase,
  {
    batch = FILL_HASHES,
    budgetMs = Number.POSITIVE_INFINITY,
    notice = () => {},
  }: { batch?: number; budgetMs?: number; notice?: (model: string) => void } = {},
): string[] => {
  const until = Date.now() + budgetMs
  for (const { model, dims } of modelsWithoutIndex(database))
    writeBatch(database, () => ensureVectorIndex(database, model, Number(dims)))
  writeBatch(database, () => dropOrphanBitTables(database))
  startBitIndexes(database)
  const pending = database
    .prepare(`${ROW} WHERE building IS NOT NULL OR (format = 'float' AND ready = 0) ORDER BY id`)
    .all()
    .map(rowOf)
  for (const row of pending) {
    if (Date.now() >= until) break
    const format = row.building === null ? "float" : "bit"
    if (reached(row, format) === "") notice(row.model)
    fillTable(database, row, format, batch, until)
  }
  return pending.map(({ model }) => model)
}

export interface IndexFilter {
  kind: string
  account: number
  chat?: number
  since?: number
  before?: number
}

/**
 * vec0 measures in float32 and the scan in float64, so two results closer than this may swap. Far above float32's
 * error at these lengths, far below any distance that matters for ranking.
 */
const NEAR_TIE = 1e-5

/** vec0 refuses a k above this. */
const MAX_K = 4_096

/**
 * How many candidates a bit index gives `survivors` to score by the full vectors. The smallest depth that kept
 * recall@10 at 0.99 or above against the exact answer (cli-testing `performance/search/bit-vector-index`).
 */
export const RESCORE_DEPTH = 2_000

export interface Candidate {
  id: number
  hash: string
  /** The index's own distance: cosine for a float index (none for a zero vector), differing bits for a bit one. */
  distance: number | null
}

const knn = (database: CacheDatabase, index: VectorIndex, filter: IndexFilter, query: Float32Array, k: number) =>
  database
    .prepare(
      `SELECT rowid AS id, hash, distance FROM ${index.table}
        WHERE embedding MATCH ${index.format === "bit" ? "vec_quantize_binary(?)" : "?"} AND k = ? AND kind = ?
        AND account = ?
        ${filter.chat === undefined ? "" : "AND chat = ?"}
        ${filter.since === undefined ? "" : "AND occurred_at >= ?"}
        ${filter.before === undefined ? "" : "AND occurred_at < ?"}`,
    )
    .all(
      new Uint8Array(query.buffer, query.byteOffset, query.byteLength),
      BigInt(k),
      filter.kind,
      // node:sqlite binds a JS number as REAL, which vec0's integer columns refuse.
      BigInt(filter.account),
      ...[filter.chat, filter.since, filter.before].flatMap((value) => (value === undefined ? [] : [BigInt(value)])),
    ) as unknown as Candidate[]

/**
 * The best `limit` results by the index, or `undefined` when the caller must scan: no ready index for the model, or
 * too few results within the most candidates vec0 returns. `survivors` applies the scan's own SQL to the candidates,
 * in the scan's order (and checks each one's hash, so a reused chunk id is never taken for the old chunk), scores
 * them by the full vectors, and names the chunks behind its best `limit` results.
 *
 * A bit index ranks by differing sign bits, so its answer is the best of `RESCORE_DEPTH` candidates (or `limit` × 4),
 * not a proof: a partition smaller than that is read whole and is exact. Candidates the filters drop ask for more.
 *
 * A float index measures the true cosine, so its answer is exact once each result is nearer than the last candidate
 * by more than `NEAR_TIE`: every row nearer than that is among the candidates, and the rest cannot outrank them even
 * where float32 and float64 disagree. A text many chunks share has one vector, so a tie that crosses the last
 * candidate asks for more, as the scan's order decides it.
 *
 * With `nearestOnly` the most candidates are asked for at once and what they hold is the answer: across all chats the
 * exact answer was rarely within them, and the scan that followed read every vector of the store (15 s cold).
 */
export const searchIndex = <T>(
  database: CacheDatabase,
  model: string,
  filter: IndexFilter,
  query: Float32Array,
  limit: number,
  survivors: (candidates: Candidate[]) => { results: T[]; best: number[] },
  nearestOnly = false,
): T[] | undefined => {
  const index = vectorIndexOf(database, model)
  if (!index?.ready || index.dims !== query.length) return undefined
  const least = index.format === "bit" ? RESCORE_DEPTH : 100
  let k = nearestOnly ? MAX_K : Math.min(MAX_K, Math.max(least, limit * 4))
  for (;;) {
    const candidates = knn(database, index, filter, query, k)
    const { results, best } = survivors(candidates)
    if (candidates.length < k) return results
    if (index.format === "bit") {
      if (best.length >= limit) return results
    } else {
      const edge = candidates.at(-1)?.distance ?? null
      const distance = new Map(candidates.map((candidate) => [candidate.id, candidate.distance]))
      // A last candidate with no distance is a zero vector: nothing is known to be nearer yet.
      const nearer = (id: number) => edge !== null && (distance.get(id) ?? edge) < edge - NEAR_TIE
      if (best.length >= limit && best.every(nearer)) return results
    }
    if (k === MAX_K) return nearestOnly ? results : undefined
    k = Math.min(MAX_K, k * 4)
  }
}

/**
 * Per model, `store check`'s safety net: the rows the index searches hold against the rows `source` derives now,
 * compared whole (chunk, kind, account, chat, time, hash, vector) both ways. `missing` are rows the index lacks or
 * holds wrong; `extra` rows it should not hold.
 */
export const vectorIndexCounts = (database: CacheDatabase) =>
  database
    .prepare(`${ROW} ORDER BY id`)
    .all()
    .map(rowOf)
    .map(({ id, model, dims, ready, format, building }) => {
      const held = `SELECT ${COLUMNS} FROM ${format === "bit" ? bitTable(id) : floatTable(id)}`
      const wanted = source(model, dims, format)
      const count = (sql: string) => Number(database.prepare(`SELECT count(*) AS n FROM (${sql})`).get()?.n ?? 0)
      return {
        model,
        dims,
        ready: format === "bit" ? building === null : ready === 1,
        indexed: count(held),
        expected: count(wanted),
        missing: count(`${wanted} EXCEPT ${held}`),
        extra: count(`${held} EXCEPT ${wanted}`),
      }
    })

/**
 * The one rule for a vector whose text may be gone: it goes once no chunk of any kind holds its hash, for every model.
 * Call it with the hashes a write released, after that write's new chunks are in, so a text that comes back keeps its
 * vector. The key is (model, content_hash): naming each model reaches the row by the key; the hash alone scans every
 * vector.
 */
export const dropUnusedVectors = (database: CacheDatabase, hashes: Iterable<string>): void => {
  const unique = new Set(hashes)
  if (unique.size === 0) return
  const models = database
    .prepare(
      `WITH RECURSIVE m(model) AS (SELECT min(model) FROM embeddings
         UNION ALL SELECT (SELECT min(model) FROM embeddings WHERE model > m.model) FROM m WHERE m.model IS NOT NULL)
       SELECT model FROM m WHERE model IS NOT NULL`,
    )
    .all()
    .map(({ model }) => String(model))
  const drop = database.prepare(
    "DELETE FROM embeddings WHERE model = ? AND content_hash = ? AND NOT EXISTS (SELECT 1 FROM chunks WHERE content_hash = ?)",
  )
  for (const hash of unique) for (const model of models) drop.run(model, hash, hash)
}

/**
 * Every vector of `model` and its index, inside the caller's transaction; how many vectors. The index goes first, so
 * the delete trigger has no index left to re-derive rows for.
 */
export const dropModelVectors = (database: CacheDatabase, model: string): number => {
  const raw = database.prepare(`${ROW} WHERE model = ?`).get(model)
  if (raw) {
    const { id } = rowOf(raw)
    for (const table of [floatTable(id), bitTable(id)]) dropTable(database, table)
    database.prepare("DELETE FROM vector_indexes WHERE model = ?").run(model)
  }
  return database.prepare("DELETE FROM embeddings WHERE model = ? RETURNING 1").all(model).length
}

/** Every vector no chunk holds, left by a build before `dropUnusedVectors` covered every write; how many. */
export const dropAllUnusedVectors = (database: CacheDatabase): number =>
  database
    .prepare(
      "DELETE FROM embeddings WHERE NOT EXISTS (SELECT 1 FROM chunks k WHERE k.content_hash = embeddings.content_hash) RETURNING 1",
    )
    .all().length
