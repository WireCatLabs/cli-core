import type { CacheDatabase, SqlValue } from "../driver.js"
import type { Corpus } from "./lucene-fields.js"

/** How much a cut of the candidates grows when the rows it kept do not fill the page. */
const CUT_GROWTH = 4
/** About how many time index entries one page holds: the walk pays one page per this many. */
const NEWEST_WALK = 256

interface Compiled {
  database: CacheDatabase
  corpus: Corpus
  /** The `WITH` clause; its first table is `d`, the candidates, made by `driver`. */
  withRanking: string
  ranked: { sql: string[]; params: SqlValue[] }
  driver: { params: SqlValue[] } | undefined
  /** Set when `f` holds the bm25 of the candidates. */
  ranking: string | undefined
}

/**
 * A word's start can name thousands of candidates, and the page statement read every one's row before it kept a
 * page. Their order is the index keys (`keys`: tiers and bm25, `undefined` when another key comes first), then the
 * newest first. Both are read without a row: the keys from the word index, the time from an index on it. The page
 * statement runs on the first `size` candidates in that order and every tie of the last; each candidate left out
 * sorts after each one kept, so a page it fills is the page all of them give. Otherwise the cut grows, and at last
 * the statement runs on every candidate. `tail` are the parameters after the `WITH` clause's.
 */
export const pageFromCut = (
  { database, corpus, withRanking, ranked, driver, ranking }: Compiled,
  { keys, notIn }: { keys: string | undefined; notIn: string },
  sql: (withRanking: string) => string,
  tail: SqlValue[],
): Record<string, unknown>[] => {
  const need = Number(tail.at(-1))
  const page = (clause: string, params: SqlValue[]) => database.prepare(sql(clause)).all(...params, ...tail)
  if (!driver || keys === undefined) return page(withRanking, ranked.params)
  const placed = database
    .prepare(
      `${withRanking}SELECT m.id AS id, DENSE_RANK() OVER (ORDER BY ${keys || "NULL"}) AS place FROM d m` +
        `${ranking ? " LEFT JOIN f ON f.id=m.id" : ""}${notIn} ORDER BY place`,
    )
    .all(...ranked.params)
    .map(({ id, place }) => ({ id: Number(id), place: Number(place) }))
  const cut = `WITH ${["d(id) AS MATERIALIZED (SELECT value FROM json_each(?))", ...ranked.sql.slice(1)].join(", ")} `
  const rest = ranked.params.slice(driver.params.length)
  const { table, time } = corpus.newest
  const rows = Number(database.prepare(`SELECT max(id) AS n FROM ${table}`).get()?.n ?? 0)
  const keptOf = (size: number): number[] => {
    const last = placed[size - 1]?.place
    const before = placed.filter(({ place }) => place < (last as number)).map(({ id }) => id)
    const group = placed.filter(({ place }) => place === last).map(({ id }) => id)
    const room = size - before.length
    // The walk reads about room × rows ÷ group index entries; without it, each of the group's rows is a page.
    if (group.length <= room || group.length * group.length * NEWEST_WALK < room * rows) return [...before, ...group]
    const listed = JSON.stringify(group)
    const newest = database
      .prepare(
        `SELECT id, ${time} AS at FROM ${table} WHERE +id IN (SELECT value FROM json_each(?)) ORDER BY ${time} DESC LIMIT ?`,
      )
      .all(listed, room)
    const at = newest.at(-1)?.at
    // NULL sorts last newest first, so a NULL at the cut leaves the rest of the group tied with it.
    if (newest.length < room || at == null) return [...before, ...group]
    const ties = database
      .prepare(`SELECT id FROM ${table} WHERE ${time} = ? AND +id IN (SELECT value FROM json_each(?))`)
      .all(at as SqlValue, listed)
    return [...new Set([...before, ...newest.map(({ id }) => Number(id)), ...ties.map(({ id }) => Number(id))])]
  }
  for (let size = need * CUT_GROWTH; size < placed.length; size *= CUT_GROWTH) {
    const kept = keptOf(size)
    if (kept.length === placed.length) break
    const found = page(cut, [JSON.stringify(kept), ...rest])
    if (found.length >= need) return found
  }
  return page(withRanking, ranked.params)
}
