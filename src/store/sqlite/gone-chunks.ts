import type { CacheDatabase } from "../driver.js"
import { assertOutsideWrite, letWaitersIn, write } from "./transaction.js"
import { dropUnusedVectors } from "./vector-index.js"

/** Chunks one read looks at: outside the lock, so its size bounds only how long the event loop waits. */
export const GONE_SCAN_PAGE = 20_000

/** Gone chunks one write drops: each takes about seven rows with its vector and the triggers' rows. */
export const GONE_DROP_BATCH = 500

/**
 * Drops the chunks of `type` whose owner is gone, and the vectors only they used; how many. `live` is SQL over the
 * chunk `k` that holds while its owner is live; `where`, SQL over `k` that narrows the chunks looked at. The gone ones
 * are found by pages read without the lock, then dropped in writes of `GONE_DROP_BATCH` with `live` checked again
 * under the lock, so an owner that came back between the read and the write keeps its chunk. One write over all of
 * them read every chunk of an account under the lock: 13 s on a 5.5 GB store.
 */
export const dropGoneChunks = (
  database: CacheDatabase,
  {
    type,
    live,
    where = "1",
    scanPage = GONE_SCAN_PAGE,
  }: { type: string; live: string; where?: string; scanPage?: number },
): number => {
  assertOutsideWrite(database)
  const page = database.prepare(
    `SELECT k.id, k.chunkable_id AS owner, k.position, NOT (${live}) AS gone FROM chunks k
      WHERE k.chunkable_type = ? AND (k.chunkable_id, k.position) > (?, ?) AND ${where}
      ORDER BY k.chunkable_id, k.position LIMIT ?`,
  )
  const drop = database.prepare(
    `DELETE FROM chunks AS k WHERE k.id IN (SELECT value FROM json_each(?)) AND NOT (${live})
      RETURNING content_hash AS hash`,
  )
  let dropped = 0
  for (let owner = -1, position = -1; ; ) {
    const rows = page.all(type, owner, position, scanPage)
    const gone = rows.filter((row) => Number(row.gone)).map((row) => Number(row.id))
    for (let from = 0; from < gone.length; from += GONE_DROP_BATCH) {
      write(
        database,
        () => {
          const hashes = drop
            .all(JSON.stringify(gone.slice(from, from + GONE_DROP_BATCH)))
            .map(({ hash }) => String(hash))
          dropUnusedVectors(database, hashes)
          dropped += hashes.length
        },
        { rebuildable: true },
      )
      letWaitersIn()
    }
    const last = rows.at(-1)
    if (!last || rows.length < scanPage) return dropped
    owner = Number(last.owner)
    position = Number(last.position)
  }
}
