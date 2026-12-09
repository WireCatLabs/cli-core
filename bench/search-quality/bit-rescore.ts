// How deep a bit vector index must be rescored by the full vectors to keep recall@10 at 0.99, and what it costs in
// time and bytes against the float index it replaces (cli-testing performance/search/bit-vector-index).
//
//   pnpm build
//   node bench/search-quality/bit-rescore.ts <out.json> <size> <models dir|-> <questions.json|-> <store.db>...
//
// <store.db>: copies of stores built from public or synthetic data, read immutable; their embeddinggemma vectors,
// one per text, are the pool. <size> above the pool adds copies of pool vectors moved by noise, as far as a real
// vector is from its nearest neighbour, so the crowd near each answer grows as in a larger archive. Every vector goes
// into one partition (one account, one kind): the hardest case, since vec0 ranks within a partition.
// Queries: 500 pool vectors held out of the store, and, with a models dir, the questions embedded as queries.
import { DatabaseSync } from "node:sqlite"
import { mkdtempSync, writeFileSync } from "node:fs"
import { cpus, platform, release, tmpdir, totalmem } from "node:os"
import { join } from "node:path"
import { performance } from "node:perf_hooks"
import { openEmbedder } from "../../dist/embeddings/embed.js"
import { textModel } from "../../dist/embeddings/models.js"
import { nearestMessages } from "../../dist/store/sqlite/message-chunks.js"
import { openStoreContext } from "../../dist/store/sqlite/open-store.js"
import { RESCORE_DEPTH, vectorIndexOf } from "../../dist/store/sqlite/vector-index.js"
import { saveVectors } from "../../dist/store/sqlite/vectors.js"

const [out, sizeArg, modelsDir, questionsPath, ...stores] = process.argv.slice(2)
if (!out || !sizeArg || !modelsDir || !questionsPath || stores.length === 0)
  throw new Error("usage: bit-rescore.ts <out.json> <size> <models dir|-> <questions.json|-> <store.db>...")
const MODEL = "local:embeddinggemma:768"
const DIMS = 768
const HELD_OUT = 500
const DEPTHS = [100, 400, 1000, 2000, 4096]
const TOP = 10

let seed = 20261209
const rand = () => {
  seed = (seed * 1_664_525 + 1_013_904_223) >>> 0
  return seed / 4_294_967_296
}
const gauss = () => Math.sqrt(-2 * Math.log(rand() + 1e-12)) * Math.cos(2 * Math.PI * rand())
const unit = (vector: Float32Array) => {
  let sum = 0
  for (const value of vector) sum += value * value
  const length = Math.sqrt(sum)
  return vector.map((value) => value / length)
}
const dot = (a: Float32Array, b: Float32Array) => {
  let sum = 0
  for (let n = 0; n < a.length; n++) sum += (a[n] as number) * (b[n] as number)
  return sum
}
const floats = (blob: Uint8Array) => new Float32Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength))
const median = (values: number[]) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0
const p95 = (values: number[]) => values.toSorted((a, b) => a - b)[Math.floor(values.length * 0.95)] ?? 0

// The pool: one vector per text across the copies.
const pool = new Map<string, Float32Array>()
for (const path of stores) {
  const database = new DatabaseSync(`file:${path}?immutable=1`, { readOnly: true })
  for (const row of database
    .prepare("SELECT content_hash AS hash, vector FROM embeddings WHERE model = ?")
    .all(MODEL) as { hash: string; vector: Uint8Array }[])
    if (!pool.has(row.hash)) pool.set(row.hash, floats(row.vector))
  database.close()
}
const all = [...pool.values()]
for (let n = all.length - 1; n > 0; n--) {
  const other = Math.floor(rand() * (n + 1))
  ;[all[n], all[other]] = [all[other] as Float32Array, all[n] as Float32Array]
}
const queries = all.splice(0, HELD_OUT)
const real = all.length

// How far a real vector is from its nearest neighbour, on a sample: the noise of the added copies.
const nearestCosines = queries.slice(0, 200).map((query) => Math.max(...all.map((vector) => dot(query, vector))))
const nearCosine = median(nearestCosines)
const sigma = Math.sqrt((1 / (nearCosine * nearCosine) - 1) / DIMS)
const size = Math.max(real, Number(sizeArg))
while (all.length < size) {
  const base = all[Math.floor(rand() * real)] as Float32Array
  all.push(unit(base.map((value) => value + gauss() * sigma)))
}

const questions: Float32Array[] = []
if (modelsDir !== "-" && questionsPath !== "-") {
  const texts = (JSON.parse(await import("node:fs").then(({ readFileSync }) => readFileSync(questionsPath, "utf8"))) as {
    text: string
  }[]).map(({ text }) => text)
  const embedder = await openEmbedder(textModel("embeddinggemma"), modelsDir, { threads: 4 })
  questions.push(...(await embedder.embed(texts, "query")))
  await embedder.close()
}

// The store, through the store's own code: one account, one chat, a message and its chunk per vector.
const folder = mkdtempSync(join(tmpdir(), "bit-rescore-"))
const context = await openStoreContext({ path: join(folder, "wirecat.db") })
const { database } = context
const built = performance.now()
const account = Number(
  database
    .prepare(
      "INSERT INTO accounts (provider, external_id, created_at, updated_at) VALUES ('bench', 'a', 1, 1) RETURNING id",
    )
    .get()?.id,
)
const chat = Number(
  database
    .prepare(
      `INSERT INTO chats (account_id, external_id, kind, searchable, created_at, updated_at)
        VALUES (?, 'c', 'group', 1, 1, 1) RETURNING id`,
    )
    .get(account)?.id,
)
const message = database.prepare(
  `INSERT INTO messages (chat_id, account_id, external_id, sent_at, text, source, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'x', 'bench', 1, 1) RETURNING id`,
)
const chunk = database.prepare(
  `INSERT INTO chunks (chunkable_type, chunkable_id, position, start_offset, end_offset, content_hash, account_id,
    occurred_at, created_at, updated_at) VALUES ('message', ?, 0, 0, 1, ?, ?, ?, 1, 1) RETURNING id`,
)
const chunkIds: number[] = []
const BATCH = 5_000
for (let from = 0; from < all.length; from += BATCH) {
  database.exec("BEGIN")
  const batch = all.slice(from, from + BATCH).map((vector, n) => {
    const at = from + n
    const id = Number(message.get(chat, account, `m${at}`, at)?.id)
    chunkIds.push(Number(chunk.get(id, `h${at}`, account, at)?.id))
    return { hash: `h${at}`, vector }
  })
  saveVectors(context, MODEL, DIMS, batch)
  database.exec("COMMIT")
}
const buildMs = performance.now() - built
const index = vectorIndexOf(database, MODEL)
if (index?.format !== "bit" || !index.ready) throw new Error(`expected a ready bit index, got ${JSON.stringify(index)}`)

// The float index the bit one replaces, filled from the same rows into the table version 90 searched, for its bytes and
// its time through the same production path.
const floatTable = index.table.replace(/_bit$/, "")
database.exec(`INSERT INTO ${floatTable} (rowid, kind, account, chat, occurred_at, embedding, hash)
  SELECT b.rowid, b.kind, b.account, b.chat, b.occurred_at, v.vector, b.hash FROM ${index.table} b
    CROSS JOIN chunks k ON k.id = b.rowid JOIN embeddings v ON v.model = '${MODEL}' AND v.content_hash = k.content_hash`)
const useFloat = (on: boolean) =>
  database
    .prepare("UPDATE vector_indexes SET format = ?, ready = ? WHERE model = ?")
    .run(on ? "float" : "bit", on ? 1 : 2, MODEL)

const vectorOf = new Map(chunkIds.map((id, at) => [id, all[at] as Float32Array]))
const exactTop = (query: Float32Array) =>
  chunkIds
    .map((id) => ({ id, score: dot(query, vectorOf.get(id) as Float32Array) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, TOP)
    .map(({ id }) => id)

// CROSS JOIN keeps chunks first, as production's rescore does: otherwise SQLite reads every vector of the model.
const vectorsOf = database.prepare(
  `SELECT k.id, v.vector FROM chunks k CROSS JOIN embeddings v ON v.model = '${MODEL}'
    AND v.content_hash = k.content_hash WHERE k.id IN (SELECT value FROM json_each(?))`,
)
const rescored = (query: Float32Array, ids: number[]) =>
  (vectorsOf.all(JSON.stringify(ids)) as { id: number; vector: Uint8Array }[])
    .map(({ id, vector }) => ({ id: Number(id), score: dot(query, floats(vector)) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, TOP)
    .map(({ id }) => id)
const bytes = (query: Float32Array) => new Uint8Array(query.buffer, query.byteOffset, query.byteLength)
const knn = (table: string, match: string) =>
  database.prepare(
    `SELECT rowid AS id FROM ${table} WHERE embedding MATCH ${match} AND k = ? AND kind = 'message' AND account = ?`,
  )
const bitKnn = knn(index.table, "vec_quantize_binary(?)")
const floatKnn = knn(floatTable, "?")

// A variant sqlite-vec cannot index as is, measured in JS for recall only: sign bits of the vector less the pool's mean.
const mean = new Float32Array(DIMS)
for (const vector of all) for (let d = 0; d < DIMS; d++) mean[d] = (mean[d] as number) + (vector[d] as number) / all.length
const WORDS = DIMS / 32
const signs = (vector: Float32Array) => {
  const words = new Uint32Array(WORDS)
  for (let d = 0; d < DIMS; d++) if ((vector[d] as number) > (mean[d] as number)) words[d >> 5] |= 1 << (d & 31)
  return words
}
const centred = chunkIds.map((id) => ({ id, words: signs(vectorOf.get(id) as Float32Array) }))
const popcount = (x: number) => {
  x -= (x >>> 1) & 0x55555555
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333)
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24
}
const centredTop = (query: Float32Array, depth: number) => {
  const words = signs(query)
  const near = centred
    .map(({ id, words: other }) => {
      let differ = 0
      for (let w = 0; w < WORDS; w++) differ += popcount(((words[w] as number) ^ (other[w] as number)) >>> 0)
      return { id, differ }
    })
    .sort((a, b) => a.differ - b.differ)
    .slice(0, depth)
  return near
    .map(({ id }) => ({ id, score: dot(query, vectorOf.get(id) as Float32Array) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, TOP)
    .map(({ id }) => id)
}

// Past this many vectors the JS variant would take longer than the rest of the run, and it lost at 18,738.
const CENTRED_UP_TO = 50_000

const measure = (set: Float32Array[]) => {
  const truth = set.map(exactTop)
  const recall = (found: number[][]) =>
    found.reduce((sum, ids, n) => sum + ids.filter((id) => (truth[n] as number[]).includes(id)).length, 0) /
    (set.length * TOP)
  const timed = (search: (query: Float32Array) => number[]) => {
    const found: number[][] = []
    const ms: number[] = []
    for (const query of set) {
      const start = performance.now()
      found.push(search(query))
      ms.push(performance.now() - start)
    }
    return { recall: recall(found), medianMs: median(ms), p95Ms: p95(ms) }
  }
  const ids = (rows: unknown[]) => (rows as { id: number }[]).map(({ id }) => Number(id))
  const production = () =>
    timed((query) =>
      nearestMessages(context, account, { model: MODEL, limit: TOP, query }).map(
        ({ messageId }) => chunkIds[Number(String(messageId).slice(1))] as number,
      ),
    )
  const bitProduction = production()
  useFloat(true)
  const floatProduction = production()
  useFloat(false)
  return {
    queries: set.length,
    float: timed((query) => rescored(query, ids(floatKnn.all(bytes(query), 100n, BigInt(account))))),
    bit: Object.fromEntries(
      DEPTHS.map((depth) => [
        depth,
        timed((query) => rescored(query, ids(bitKnn.all(bytes(query), BigInt(depth), BigInt(account))))),
      ]),
    ),
    ...(all.length <= CENTRED_UP_TO
      ? {
          centredRecall: Object.fromEntries(
            DEPTHS.map((depth) => [depth, timed((query) => centredTop(query, depth)).recall]),
          ),
        }
      : {}),
    // `nearestMessages` end to end: the bit index at RESCORE_DEPTH, then the float index version 90 searched.
    production: { bit: bitProduction, float: floatProduction },
  }
}

const sizes = Object.fromEntries(
  (
    database
      .prepare(
        `SELECT CASE WHEN name LIKE '${index.table}%' THEN 'bit index' WHEN name LIKE '${floatTable}%' THEN 'float index'
          WHEN name = 'embeddings' OR name LIKE 'sqlite_autoindex_embeddings%' THEN 'embeddings' END AS part,
          sum(pgsize) AS bytes FROM dbstat GROUP BY part HAVING part IS NOT NULL`,
      )
      .all() as { part: string; bytes: number }[]
  ).map(({ part, bytes }) => [part, Number(bytes)]),
)

const result = {
  at: new Date().toISOString(),
  machine: { cpu: cpus()[0]?.model, threads: cpus().length, memoryGiB: totalmem() / 2 ** 30, platform: platform(), release: release(), node: process.version },
  sqliteVec: database.prepare("SELECT vec_version() AS v").get()?.v,
  pool: { stores: stores.length, real, heldOut: HELD_OUT, nearCosine, sigma, size: all.length },
  rescoreDepth: RESCORE_DEPTH,
  buildMs,
  bytes: sizes,
  heldOut: measure(queries),
  ...(questions.length ? { questions: measure(questions) } : {}),
}
writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`)
database.close()
console.log(JSON.stringify({ out, folder, size: all.length }))
