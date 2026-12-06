import { CHUNK_CHARS, chunkHash, splitText } from "../../conversations/chunks.js"
import { type CacheDatabase, isQueryOnly } from "../driver.js"
import { noteIndexText } from "./index-text.js"
import { backfillByBytes, write } from "./transaction.js"
import { dropUnusedVectors, searchIndex } from "./vector-index.js"
import { dot } from "./vectors.js"

/** `chunks.chunkable_type` of a post's or a page's pieces; `chunkable_id` is `content_posts.id`. */
export const CONTENT_CHUNK = "content_post"

const textOf = (title: string | null, body: string | null): string => noteIndexText(title, body ?? "")

// SQLite's `trim` takes these four only, JavaScript's more: both sides must agree on which posts have no text, or the
// refresh would read such a post again at every run.
const BLANK = /^[ \t\n\r]*$/u
const BLANK_SQL = "' ' || char(9, 10, 13)"

const piecesOf = (text: string) => {
  if (BLANK.test(text)) return []
  return splitText(text, CHUNK_CHARS).map(({ start, end }) => ({ start, end, hash: chunkHash(text.slice(start, end)) }))
}

export interface ChunkedPost {
  id: number
  accountId: number
  title: string | null
  body: string | null
  occurredAt: number
  scope: string | null
}

/**
 * Inside the caller's write: makes the post's chunks its text's, and answers the hashes it released and how many
 * chunks it wrote, or `undefined` when they already were. The caller drops the vectors of those once every new chunk
 * is in, so a text another post or account still holds keeps its vector.
 */
export const contentChunkWriter = (database: CacheDatabase) => {
  const held = database.prepare(
    `SELECT start_offset AS start, end_offset AS end, content_hash AS hash FROM chunks
      WHERE chunkable_type = '${CONTENT_CHUNK}' AND chunkable_id = ? ORDER BY position`,
  )
  const drop = database.prepare(`DELETE FROM chunks WHERE chunkable_type = '${CONTENT_CHUNK}' AND chunkable_id = ?`)
  const insert = database.prepare(
    "INSERT INTO chunks (chunkable_type, chunkable_id, position, start_offset, end_offset, content_hash, scope, " +
      `account_id, occurred_at, created_at, updated_at) VALUES ('${CONTENT_CHUNK}', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  return (post: ChunkedPost, at: number): { released: string[]; written: number } | undefined => {
    const wanted = piecesOf(textOf(post.title, post.body))
    const before = held.all(post.id).map((row) => ({
      start: Number(row.start),
      end: Number(row.end),
      hash: String(row.hash),
    }))
    const same =
      before.length === wanted.length &&
      before.every((one, at) => {
        const other = wanted[at]
        return other !== undefined && one.start === other.start && one.end === other.end && one.hash === other.hash
      })
    if (same) return undefined
    drop.run(post.id)
    wanted.forEach(({ start, end, hash }, position) => {
      insert.run(post.id, position, start, end, hash, post.scope, post.accountId, post.occurredAt, at, at)
    })
    return { released: before.map(({ hash }) => hash), written: wanted.length }
  }
}

/** Inside the caller's write: drops the chunks of these posts and the vectors no other chunk holds. */
export const dropContentChunks = (database: CacheDatabase, ids: readonly number[]): void => {
  if (!ids.length) return
  const released = database
    .prepare(
      `DELETE FROM chunks WHERE chunkable_type = '${CONTENT_CHUNK}' AND chunkable_id IN (SELECT value FROM json_each(?))
        RETURNING content_hash AS hash`,
    )
    .all(JSON.stringify(ids))
    .map(({ hash }) => String(hash))
  dropUnusedVectors(database, released)
}

const BACKFILL = 200

const POST_COLUMNS =
  "t.id, t.account_id, t.title, t.body, coalesce(t.published_at, t.source_updated_at, t.synced_at) AS at, a.scope"

export const chunkedPostOf = (row: Record<string, unknown>): ChunkedPost => ({
  id: Number(row.id),
  accountId: Number(row.account_id),
  title: row.title == null ? null : String(row.title),
  body: row.body == null ? null : String(row.body),
  occurredAt: Number(row.at),
  scope: row.scope == null ? null : String(row.scope),
})

/** The columns `chunkedPostOf` reads, for one post by its id. */
export const CHUNKED_POST = `SELECT ${POST_COLUMNS} FROM content_posts t JOIN accounts a ON a.id = t.account_id WHERE t.id = ?`

/**
 * Drops the chunks of posts gone from the source, then cuts the chunks of live posts that have none: those saved
 * before posts were searched by meaning. Short write transactions, `until` asked before each, so a deadline stops it
 * with `left` and the next run goes on from there; nothing under a read-only store.
 */
export const refreshContentChunks = (
  database: CacheDatabase,
  now: number,
  until: () => boolean = () => false,
): { dropped: number; added: number; left: boolean } => {
  if (isQueryOnly(database)) return { dropped: 0, added: 0, left: false }
  const dropped = write(database, () => {
    const gone = database
      .prepare(
        `DELETE FROM chunks WHERE chunkable_type = '${CONTENT_CHUNK}' AND NOT EXISTS (SELECT 1 FROM content_posts t
          WHERE t.id = chunkable_id AND t.deleted_at IS NULL) RETURNING content_hash AS hash`,
      )
      .all()
      .map(({ hash }) => String(hash))
    dropUnusedVectors(database, gone)
    return gone.length
  })
  const chunk = contentChunkWriter(database)
  let added = 0
  // A post with no text never gets a chunk: reading it again at every embed would find nothing.
  const unchunked = `t.deleted_at IS NULL AND trim(coalesce(t.title, '') || coalesce(t.body, ''), ${BLANK_SQL}) <> ''
    AND NOT EXISTS (SELECT 1 FROM chunks k WHERE k.chunkable_type = '${CONTENT_CHUNK}' AND k.chunkable_id = t.id)`
  const left = backfillByBytes(
    database,
    {
      ids: database.prepare(
        `SELECT t.id, length(CAST(coalesce(t.title, '') || coalesce(t.body, '') AS BLOB)) AS bytes FROM content_posts t
          WHERE t.id > ? AND ${unchunked} ORDER BY t.id LIMIT ?`,
      ),
      rows: database.prepare(
        `SELECT ${POST_COLUMNS} FROM content_posts t JOIN accounts a ON a.id = t.account_id
          WHERE t.id IN (SELECT value FROM json_each(?)) AND ${unchunked} ORDER BY t.id`,
      ),
      size: BACKFILL,
      until,
    },
    (rows) => {
      for (const row of rows) if (chunk(chunkedPostOf(row), now)?.written) added += 1
    },
  )
  return { dropped, added, left }
}

const LIVE =
  `k.chunkable_type = '${CONTENT_CHUNK}' AND EXISTS (SELECT 1 FROM content_posts t WHERE t.id = k.chunkable_id ` +
  "AND t.deleted_at IS NULL)"

const UNEMBEDDED = `${LIVE} AND NOT EXISTS (SELECT 1 FROM embeddings v WHERE v.model = ? AND v.content_hash = k.content_hash)`

export const contentChunksLeft = (database: CacheDatabase, model: string): number =>
  Number(
    database.prepare(`SELECT count(DISTINCT k.content_hash) AS n FROM chunks k WHERE ${UNEMBEDDED}`).get(model)?.n ?? 0,
  )

/**
 * Live posts' chunks with no vector of `model`, by hash from `after`, each with its text cut again. A chunk whose text
 * no longer hashes to its hash was cut by another build sharing the store: its post is cut again (never under a
 * read-only store) and the chunk left out, so no vector is made of other text than its hash names.
 */
export const contentChunksToEmbed = (
  database: CacheDatabase,
  model: string,
  { after, limit }: { after?: string; limit: number },
  now: number = Date.now(),
): { hash: string; text: string }[] => {
  const post = database.prepare(CHUNKED_POST)
  const stale: Record<string, unknown>[] = []
  const found = database
    .prepare(
      `SELECT k.content_hash AS hash, min(k.chunkable_id) AS owner, k.start_offset AS start, k.end_offset AS end
         FROM chunks k WHERE k.content_hash > ? AND ${UNEMBEDDED}
        GROUP BY k.content_hash ORDER BY k.content_hash LIMIT ?`,
    )
    .all(after ?? "", model, limit)
    .flatMap((row) => {
      const owner = post.get(Number(row.owner))
      if (!owner) return []
      const { title, body } = chunkedPostOf(owner)
      const text = textOf(title, body).slice(Number(row.start), Number(row.end))
      if (chunkHash(text) === String(row.hash)) return [{ hash: String(row.hash), text }]
      stale.push(owner)
      return []
    })
  if (stale.length && !isQueryOnly(database))
    write(database, () => {
      const chunk = contentChunkWriter(database)
      const released: string[] = []
      for (const owner of stale)
        for (const hash of chunk(chunkedPostOf(owner), now)?.released ?? []) released.push(hash)
      dropUnusedVectors(database, released)
    })
  return found
}

export const contentEmbedded = (database: CacheDatabase, model: string, accountIds: readonly number[]): boolean =>
  accountIds.length > 0 &&
  database
    .prepare(
      `SELECT 1 FROM chunks k JOIN embeddings v ON v.model = ? AND v.content_hash = k.content_hash
        WHERE ${LIVE} AND k.account_id IN (SELECT value FROM json_each(?)) LIMIT 1`,
    )
    .get(model, JSON.stringify(accountIds)) !== undefined

const SCAN_PAGE = 5_000

interface Best {
  owner: number
  chunk: number
  score: number
}

/** Each post scored by its best chunk, best first; equal scores by post, so the index and the scan agree. */
const ranked = (best: Map<number, Best>, limit: number) =>
  [...best.values()].sort((a, b) => b.score - a.score || a.owner - b.owner).slice(0, limit)

/**
 * The account's live posts nearest to `query` by their best chunk's vector of `model`: by the model's vector index,
 * or by a scan of the account's chunks while it has none.
 */
export const nearestContentPosts = (
  database: CacheDatabase,
  model: string,
  query: Float32Array,
  { accountId, limit }: { accountId: number; limit: number },
): { owner: number; score: number }[] => {
  const columns = `k.id, k.chunkable_id AS owner, k.content_hash AS hash, v.vector
    FROM chunks k JOIN embeddings v ON v.model = ? AND v.content_hash = k.content_hash
    WHERE ${LIVE} AND k.account_id = ?`
  const keep = (best: Map<number, Best>, row: Record<string, unknown>) => {
    const score = dot(query, row.vector as Uint8Array)
    const owner = Number(row.owner)
    if (score > (best.get(owner)?.score ?? Number.NEGATIVE_INFINITY))
      best.set(owner, { owner, chunk: Number(row.id), score })
  }
  const candidates = database.prepare(`SELECT ${columns} AND k.id IN (SELECT value FROM json_each(?)) ORDER BY k.id`)
  const indexed = searchIndex(database, model, { kind: CONTENT_CHUNK, account: accountId }, query, limit, (near) => {
    const hashes = new Map(near.map(({ id, hash }) => [id, hash]))
    const best = new Map<number, Best>()
    for (const row of candidates.all(model, accountId, JSON.stringify([...hashes.keys()])))
      if (hashes.get(Number(row.id)) === row.hash) keep(best, row)
    const results = ranked(best, limit)
    return { results, best: results.map(({ chunk }) => chunk) }
  })
  const plain = (found: Best[]) => found.map(({ owner, score }) => ({ owner, score }))
  if (indexed) return plain(indexed)
  const page = database.prepare(`SELECT ${columns} AND k.id > ? ORDER BY k.id LIMIT ?`)
  const best = new Map<number, Best>()
  let after = 0
  for (;;) {
    const rows = page.all(model, accountId, after, SCAN_PAGE)
    for (const row of rows) keep(best, row)
    const last = rows.at(-1)
    if (!last || rows.length < SCAN_PAGE) break
    after = Number(last.id)
  }
  return plain(ranked(best, limit))
}
