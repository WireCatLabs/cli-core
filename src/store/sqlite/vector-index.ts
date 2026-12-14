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
 * Since store version 95 the index holds one signed byte per dimension (`int8`, a quarter of the float one):
 * `embeddings` already holds every full vector, and `survivors` scores the candidates by those.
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
    ${format === "int8" ? QUANTIZE("v.vector") : "v.vector"}, k.content_hash
  FROM chunks k JOIN embeddings v ON v.model = ${literal(model)} AND v.content_hash = k.content_hash
    AND length(v.vector) = ${dims * 4}`

/** `source`'s rows by name, with the full float vectors, narrowed by `where` on `k` (chunks) and `v` (embeddings). */
export const indexRowsSql = (model: string, dims: number, where: string): string =>
  `WITH s(id, kind, account, chat, occurred_at, vector, hash) AS (${source(model, dims, "float")} ${where})
    SELECT * FROM s`

/**
 * sqlite-vec's `unit` scale maps -1…1 to -128…127 and clips beyond. Every stored vector has length one (below), so
 * no value of any model's vector is past 1. Not `vec_normalize` here: it turns a zero vector into NaN, which the
 * quantizer makes 127 in every dimension.
 */
const QUANTIZE = (vector: string) => `vec_quantize_int8(${vector}, 'unit')`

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

type Format = "float" | "int8"

export interface VectorIndex {
  table: string
  dims: number
  ready: boolean
  format: Format
}

const floatTable = (id: number) => `vector_index_${id}`
/**
 * Outside the `vector_index_[0-9]*` names that `store recover` of a build before version 95 drops with only their
 * `_redo` trigger: it would leave this table's `_undo` trigger behind, naming a table that is gone, and every later
 * write of a chunk or a vector would fail. Inside `vector_index_%`, which every build treats as derived.
 */
const int8Table = (id: number) => `vector_index_int8_${id}`

/**
 * `ready` of a row whose index is int8. Builds before version 95 search a row whose `ready` is 1 by a float query and
 * fill one whose `ready` is 0 with float vectors, both refused by an int8 index; any other value, they scan.
 */
const INT8_ROW = 2

interface IndexRow {
  id: number
  model: string
  dims: number
  ready: number
  format: Format
  /** While the int8 table is filled: the last `content_hash` the fill reached; null once it holds every vector. */
  building: string | null
}

const ROW = "SELECT id, model, dims, ready, format, building FROM vector_indexes"
/** `ROW` on a file from before store version 95 too, which `store check` and a read-only open read as they are. */
const rowsAsIs = (database: CacheDatabase) =>
  database.prepare("SELECT 1 FROM pragma_table_info('vector_indexes') WHERE name = 'building'").get()
    ? ROW
    : "SELECT id, model, dims, ready, 'float' AS format, NULL AS building FROM vector_indexes"
const rowOf = (raw: Record<string, unknown>): IndexRow => ({
  id: Number(raw.id),
  model: String(raw.model),
  dims: Number(raw.dims),
  ready: Number(raw.ready),
  format: raw.format === "int8" ? "int8" : "float",
  building: raw.building === null ? null : String(raw.building),
})

export const vectorIndexOf = (database: CacheDatabase, model: string): VectorIndex | undefined => {
  const raw = database.prepare(`${rowsAsIs(database)} WHERE model = ?`).get(model)
  if (!raw) return undefined
  const row = rowOf(raw)
  return row.format === "int8"
    ? { table: int8Table(row.id), dims: row.dims, ready: row.building === null, format: "int8" }
    : { table: floatTable(row.id), dims: row.dims, ready: row.ready === 1, format: "float" }
}

const createTable = (database: CacheDatabase, table: string, embedding: string) =>
  database.exec(`CREATE VIRTUAL TABLE ${table} USING vec0(kind text partition key, account integer partition key,
    chat integer, occurred_at integer, embedding ${embedding}, +hash text)`)

const dropTable = (database: CacheDatabase, table: string) => {
  database.exec(`DROP TRIGGER IF EXISTS ${table}_undo`)
  database.exec(`DROP TRIGGER IF EXISTS ${table}_redo`)
  database.exec(`DROP TABLE IF EXISTS ${table}`)
}

/**
 * Empty, with no trigger: `store check` of a build before version 95 reads `vector_index_<id>` of every row, and its
 * row's `ready` (`INT8_ROW`) tells it nothing is there yet.
 */
const emptyFloatTable = (database: CacheDatabase, row: Pick<IndexRow, "id" | "dims">) => {
  dropTable(database, floatTable(row.id))
  createTable(database, floatTable(row.id), `float[${row.dims}] distance_metric=cosine`)
}

/**
 * The int8 table, empty, and its triggers: from now on every write keeps it in step while the fill catches up. The
 * delete has a trigger of its own: after a delete from a vec0 table, SQLite runs an `INSERT … SELECT` into it in the
 * same trigger through a temporary table, which loses the int8 type, and sqlite-vec 0.1.9 refuses the vector as
 * float32. Both triggers act only while their row is int8 or filling one: a build before version 95 that drops the
 * row (`store recover`, dropping a model) leaves the table behind, and the next open drops it.
 */
const startInt8Table = (database: CacheDatabase, row: Pick<IndexRow, "id" | "model" | "dims">) => {
  const table = int8Table(row.id)
  dropTable(database, table)
  createTable(database, table, `int8[${row.dims}] distance_metric=cosine`)
  const when = `(new.model IS NULL OR new.model = ${literal(row.model)})
    AND EXISTS (SELECT 1 FROM vector_indexes WHERE id = ${row.id} AND (format = 'int8' OR building IS NOT NULL))`
  database.exec(`CREATE TRIGGER ${table}_undo BEFORE INSERT ON vector_index_redo WHEN ${when} BEGIN
    DELETE FROM ${table} WHERE rowid = new.chunk_id;
  END`)
  database.exec(`CREATE TRIGGER ${table}_redo AFTER INSERT ON vector_index_redo WHEN ${when} BEGIN
    INSERT INTO ${table} (${COLUMNS}) ${source(row.model, row.dims, "int8")} WHERE k.id = new.chunk_id;
  END`)
}

/**
 * The model's index, made on its first vector. A model that already has vectors (an older store) is filled by
 * `fillVectorIndexes` in short batches, and searched by scan until it is ready.
 */
export const ensureVectorIndex = (database: CacheDatabase, model: string, dims: number): void => {
  if (vectorIndexOf(database, model)) return
  const held = database.prepare("SELECT 1 FROM embeddings WHERE model = ? LIMIT 1").get(model) !== undefined
  const id = Number(
    database
      .prepare(
        "INSERT INTO vector_indexes (model, dims, ready, filled_through, format, building) " +
          "VALUES (?, ?, ?, '', 'int8', ?) RETURNING id",
      )
      .get(model, dims, INT8_ROW, held ? "" : null)?.id,
  )
  emptyFloatTable(database, { id, dims })
  startInt8Table(database, { id, model, dims })
}

/**
 * Re-derives a chunk's row in one model's float index. A redo that names another model passes it by: with one trigger
 * per indexed model, saving one model's vectors rewrote every other model's rows of the same chunks too.
 */
export const createRedoTrigger = (database: CacheDatabase, table: string, model: string, dims: number): void =>
  database.exec(`CREATE TRIGGER ${table}_redo AFTER INSERT ON vector_index_redo
    WHEN new.model IS NULL OR new.model = ${literal(model)} BEGIN
    DELETE FROM ${table} WHERE rowid = new.chunk_id;
    INSERT INTO ${table} (${COLUMNS}) ${source(model, dims, "float")} WHERE k.id = new.chunk_id;
  END`)

/** Store version 91: every index made before it gets its trigger again, with the model filter. */
export const filterRedoTriggers = (database: CacheDatabase): void => {
  for (const row of database.prepare("SELECT id, model, dims FROM vector_indexes").all()) {
    const table = floatTable(Number(row.id))
    database.exec(`DROP TRIGGER IF EXISTS ${table}_redo`)
    createRedoTrigger(database, table, String(row.model), Number(row.dims))
  }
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

/** An int8 table whose row a build before version 95 dropped or made again as float. */
const dropOrphanInt8Tables = (database: CacheDatabase) => {
  const tables = database
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB 'vector_index_int8_[0-9]*' " +
        "AND sql LIKE 'CREATE VIRTUAL%'",
    )
    .all()
    .map(({ name }) => String(name))
  const kept = database.prepare(
    "SELECT 1 FROM vector_indexes WHERE id = ? AND (format = 'int8' OR building IS NOT NULL)",
  )
  const orphans = tables.filter((table) => !kept.get(Number(table.slice("vector_index_int8_".length))))
  // No write without one: a store this open cannot write must still open.
  if (orphans.length > 0)
    writeBatch(database, () => {
      for (const table of orphans) dropTable(database, table)
    })
}

/**
 * A float index starts its int8 twin, which the float one serves beside until it is full. One that was not full yet
 * serves nothing, so it gives way at once.
 */
const startInt8Indexes = (database: CacheDatabase) => {
  const rows = database.prepare(`${ROW} WHERE format = 'float' AND building IS NULL`).all().map(rowOf)
  for (const row of rows)
    writeBatch(database, () => {
      const now = database.prepare(`${ROW} WHERE id = ?`).get(row.id)
      if (!now || rowOf(now).format !== "float" || rowOf(now).building !== null) return
      if (row.ready !== 1) {
        emptyFloatTable(database, row)
        database
          .prepare("UPDATE vector_indexes SET format = 'int8', ready = ?, building = '' WHERE id = ?")
          .run(INT8_ROW, row.id)
      } else database.prepare("UPDATE vector_indexes SET building = '' WHERE id = ?").run(row.id)
      startInt8Table(database, row)
    })
}

/** Hashes per batch: a batch is one short write transaction, so other processes wait less than their timeout. */
const FILL_HASHES = 1_000

/** Hash pages into a model's int8 table until it is full (true) or `until` passes (false). */
const fillInt8Table = (database: CacheDatabase, start: IndexRow, batch: number, until: number) => {
  const table = int8Table(start.id)
  const pageOf = "k.content_hash IN (SELECT value FROM json_each(?))"
  // Rows the triggers wrote meanwhile go and come back the same: an insert that reads its own vec0 table goes
  // through a temporary table, which loses the int8 type. One row at a time: vec0 answers `rowid IN (…)` by reading
  // the whole table.
  const ids = database.prepare(`SELECT k.id FROM chunks k WHERE ${pageOf}`)
  const clear = database.prepare(`DELETE FROM ${table} WHERE rowid = ?`)
  const insert = database.prepare(`INSERT INTO ${table} (${COLUMNS}) ${source(start.model, start.dims, "int8")}
    WHERE ${pageOf}`)
  const hashes = database.prepare(
    "SELECT content_hash AS hash FROM embeddings WHERE model = ? AND content_hash > ? ORDER BY content_hash LIMIT ?",
  )
  let after = start.building ?? ""
  for (;;) {
    const done = writeBatch(database, () => {
      const raw = database.prepare(`${ROW} WHERE id = ?`).get(start.id)
      const row = raw && rowOf(raw)
      // Another process may be filling too: neither moves the other back, nor fills a table it finished.
      if (!row || row.building === null) return true
      if (row.building > after) after = row.building
      const page = (hashes.all(start.model, after, batch) as { hash: string }[]).map(({ hash }) => hash)
      if (page.length > 0) {
        for (const { id } of ids.all(JSON.stringify(page))) clear.run(id as number)
        insert.run(JSON.stringify(page))
      }
      after = page.at(-1) ?? after
      const finished = page.length < batch
      if (finished)
        database
          .prepare("UPDATE vector_indexes SET format = 'int8', ready = ?, building = NULL WHERE id = ?")
          .run(INT8_ROW, row.id)
      else database.prepare("UPDATE vector_indexes SET building = ? WHERE id = ?").run(after, row.id)
      return finished
    })
    if (done) return true
    if (Date.now() >= until) return false
  }
}

/**
 * The float rows of a model whose int8 index is full: a copy no search reads any more, about four times the int8
 * table. Each in a write of its own, the only work that holds the lock while SQLite frees its pages; a run stopped
 * before it leaves the float table's trigger, and the next run finds it.
 */
const dropFloatCopies = (database: CacheDatabase) => {
  const held = database
    .prepare(
      `SELECT i.id, i.dims FROM vector_indexes i JOIN sqlite_master t ON t.type = 'trigger'
        AND t.name = 'vector_index_' || i.id || '_redo' WHERE i.format = 'int8' AND i.building IS NULL`,
    )
    .all()
  for (const { id, dims } of held)
    writeBatch(database, () => emptyFloatTable(database, { id: Number(id), dims: Number(dims) }))
}

/**
 * Indexes the vectors a store held before its int8 index existed, in hash order from where the last batch stopped,
 * until `budgetMs` is spent; the next run goes on from there. A float index from before store version 95 keeps
 * serving until its int8 twin is full, then its rows are dropped. Returns the models it worked on.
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
  dropOrphanInt8Tables(database)
  startInt8Indexes(database)
  const pending = database.prepare(`${ROW} WHERE building IS NOT NULL ORDER BY id`).all().map(rowOf)
  for (const row of pending) {
    if (row.building === "") notice(row.model)
    // At least one batch per run, so a store whose opens are all short still gets there.
    if (!fillInt8Table(database, row, batch, until)) break
  }
  dropFloatCopies(database)
  return pending.map(({ model }) => model)
}

export interface IndexFilter {
  kind: string
  account: number
  chat?: number
  since?: number
  before?: number
  /** Chunk ids the KNN ranks among, before it ranks: a thin set would leave too few of candidates checked after. */
  ids?: readonly number[]
}

/**
 * vec0 measures in float32 and the scan in float64, so two results closer than this may swap. Far above float32's
 * error at these lengths, far below any distance that matters for ranking.
 */
const NEAR_TIE = 1e-5

/** vec0 refuses a k above this. */
export const MAX_K = 4_096

/**
 * Whether an index that ranks approximately (int8, LanceDB's PQ) has given enough: `limit` survivors, unless a text
 * shared by one of them and the last candidate is cut at the edge, where the scan's order would pick among its copies.
 * One more step at most (`grown`): an ad posted word for word in hundreds of chats only changes which copies show.
 */
export const roundedEnough = (candidates: Candidate[], best: number[], limit: number, grown: boolean): boolean => {
  const edge = candidates.at(-1)?.hash
  const hashOf = new Map(candidates.map((candidate) => [candidate.id, candidate.hash]))
  return best.length >= limit && (grown || !best.some((id) => hashOf.get(id) === edge))
}

/**
 * How many candidates an int8 index gives `survivors` to score by the full vectors, at the least. On 438,892 real
 * message vectors (EmbeddingGemma, 768 dimensions) 100 kept recall@10 at 1.000 against the exact answer, with and
 * without a chat and month filter, and 200 also recall@50; 200 cost 40 ms more cold (cli-testing
 * `performance/search/ann-in-sqlite`).
 */
export const RESCORE_DEPTH = 200

export interface Candidate {
  id: number
  hash: string
  /** The index's own cosine distance, of the int8 values for an int8 index; none for a zero vector. */
  distance: number | null
}

const knn = (database: CacheDatabase, index: VectorIndex, filter: IndexFilter, query: Float32Array, k: number) => {
  const asked = index.format === "int8" ? unitVector(query) : query
  return database
    .prepare(
      `SELECT rowid AS id, hash, distance FROM ${index.table}
        WHERE embedding MATCH ${index.format === "int8" ? QUANTIZE("?") : "?"} AND k = ? AND kind = ? AND account = ?
        ${filter.ids === undefined ? "" : "AND rowid IN (SELECT value FROM json_each(?))"}
        ${filter.chat === undefined ? "" : "AND chat = ?"}
        ${filter.since === undefined ? "" : "AND occurred_at >= ?"}
        ${filter.before === undefined ? "" : "AND occurred_at < ?"}`,
    )
    .all(
      new Uint8Array(asked.buffer, asked.byteOffset, asked.byteLength),
      BigInt(k),
      filter.kind,
      // node:sqlite binds a JS number as REAL, which vec0's integer columns refuse.
      BigInt(filter.account),
      ...(filter.ids === undefined ? [] : [JSON.stringify(filter.ids)]),
      ...[filter.chat, filter.since, filter.before].flatMap((value) => (value === undefined ? [] : [BigInt(value)])),
    ) as unknown as Candidate[]
}

/**
 * The best `limit` results by the index, or `undefined` when the caller must scan: no ready index for the model, or
 * too few results within the most candidates vec0 returns. `survivors` applies the scan's own SQL to the candidates,
 * in the scan's order (and checks each one's hash, so a reused chunk id is never taken for the old chunk), scores
 * them by the full vectors, and names the chunks behind its best `limit` results.
 *
 * An int8 index ranks by rounded values, so its answer is the best of `RESCORE_DEPTH` candidates (or `limit` × 4),
 * not a proof: a partition smaller than that is read whole and is exact. Only candidates the filters drop ask for
 * more, and once a text shared by a result and the last candidate; it never widens to prove the answer, which ended in a
 * scan of every vector (15 s cold).
 *
 * A float index (one from before store version 95, while its int8 twin fills) measures the true cosine, so its answer
 * is exact once each result is nearer than the last candidate by more than `NEAR_TIE`: every row nearer than that is
 * among the candidates, and the rest cannot outrank them even where float32 and float64 disagree. A text many chunks
 * share has one vector, so a tie that crosses the last candidate asks for more, as the scan's order decides it.
 *
 * With `nearestOnly` the candidates at hand are the answer once vec0 gives no more, never the scan: across all chats a
 * float index's exact answer was rarely within them, and the scan that followed read every vector of the store.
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
  const int8 = index.format === "int8"
  const first = nearestOnly && !int8 ? MAX_K : Math.min(MAX_K, Math.max(int8 ? RESCORE_DEPTH : 100, limit * 4))
  let k = first
  for (;;) {
    const candidates = knn(database, index, filter, query, k)
    const { results, best } = survivors(candidates)
    if (candidates.length < k) return results
    if (int8) {
      if (roundedEnough(candidates, best, limit, k > first)) return results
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
    .prepare(`${rowsAsIs(database)} ORDER BY id`)
    .all()
    .map(rowOf)
    .map(({ id, model, dims, ready, format, building }) => {
      const held = `SELECT ${COLUMNS} FROM ${format === "int8" ? int8Table(id) : floatTable(id)}`
      const wanted = source(model, dims, format)
      const count = (sql: string) => Number(database.prepare(`SELECT count(*) AS n FROM (${sql})`).get()?.n ?? 0)
      return {
        model,
        dims,
        ready: format === "int8" ? building === null : ready === 1,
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
    for (const table of [floatTable(id), int8Table(id)]) dropTable(database, table)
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
