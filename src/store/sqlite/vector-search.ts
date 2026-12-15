import type { CacheDatabase } from "../driver.js"
import { lanceOf } from "../lance/registry.js"
import {
  type Candidate,
  type IndexFilter,
  MAX_K,
  roundedEnough,
  searchIndex,
  type VectorIndex,
  vectorIndexOf,
} from "./vector-index.js"

/**
 * Full vectors LanceDB reads per candidate (`refineFactor`). On the owner's 1.1 M vectors 20 kept 0.998 of the exact top
 * 100 among 400 candidates (100 kept 0.999) and cut the LanceDB reads of a cold `search all` from 859 to 383 MB; below
 * 10 whole answers went missing in small groups. It also bounds a widened ask: 4,096 candidates fetch 82,000 vectors
 * where 100 fetched 410,000 (1.6 GB read for one query). Keeping the compressed pool as wide as the first ask's
 * instead, or not refining a widened ask, lost a third to two thirds of the answer once filters dropped nine candidates
 * in ten (cli-testing `performance/search/lancedb-settings`).
 */
export const REFINE = 20

/**
 * Whether the index may hold rows of the filter's kind and account. sqlite-vec keeps a row per 1,024 vectors of each
 * partition in `<table>_chunks` and drops it once empty, so this reads about a thousandth of the index. Read each
 * time, not cached: a rolled-back delete brings rows back without moving any change counter. A `search all` asked
 * LanceDB 83 times on the owner's store, 45 of them for a kind and account with no rows (memories every account).
 * True whenever it cannot tell.
 */
const partitionHeld = (database: CacheDatabase, index: VectorIndex, filter: IndexFilter): boolean => {
  try {
    return (
      database
        .prepare(`SELECT 1 FROM ${index.table}_chunks WHERE partition00 = ? AND partition01 = ? LIMIT 1`)
        .get(filter.kind, BigInt(Math.trunc(filter.account))) !== undefined
    )
  } catch {
    return true
  }
}

/**
 * `searchIndex` through the LanceDB folder when the owner chose it (`vector_backend`) and it can answer now; the SQLite
 * index otherwise, and whenever LanceDB fails: a missing, stale or broken folder never fails a search.
 */
export const searchVectors = async <T>(
  database: CacheDatabase,
  model: string,
  filter: IndexFilter,
  query: Float32Array,
  limit: number,
  survivors: (candidates: Candidate[]) => { results: T[]; best: number[] },
  nearestOnly = false,
): Promise<T[] | undefined> => {
  const index = vectorIndexOf(database, model)
  if (index?.ready && index.dims === query.length && !partitionHeld(database, index, filter))
    return survivors([]).results
  // The LanceDB copy filters by the four columns only: an id set would come back unfiltered and widen to a scan.
  const lance = filter.ids === undefined ? lanceOf(database) : undefined
  if (lance && index?.ready && index.dims === query.length) {
    try {
      // Lance ranks its candidates by the full vectors already (`refineFactor`): the int8 index's 200 read 142 MB cold
      // and made it no faster than int8. On 200,000 vectors four times the limit kept recall@10 ≥ 0.99 under every
      // filter (cli-testing `performance/search/lancedb-backend`).
      const first = Math.min(MAX_K, limit * 4)
      for (let k = first; ; k = Math.min(MAX_K, k * 4)) {
        const candidates = await lance.knn({ ...index, model }, filter, query, k, REFINE)
        if (!candidates) break
        const { results, best } = survivors(candidates)
        if (candidates.length < k || roundedEnough(candidates, best, limit, k > first)) return results
        if (k === MAX_K) {
          if (nearestOnly) return results
          break
        }
      }
    } catch {
      // The folder answers again once rebuilt or caught up; the SQLite index is always current.
    }
  }
  return searchIndex(database, model, filter, query, limit, survivors, nearestOnly)
}

/**
 * `searchVectors` in every partition of `kinds`: each of `accounts`, or every account and 0 (the rows of none). For
 * a search not narrowed to one account; an account with no rows of a kind is passed by (`partitionHeld`). Every partition's
 * results together, for the caller to rank, or `undefined` once one of them must scan.
 */
export const searchPartitions = async <T>(
  database: CacheDatabase,
  model: string,
  kinds: readonly string[],
  query: Float32Array,
  limit: number,
  survivors: (candidates: Candidate[]) => { results: T[]; best: number[] },
  accounts?: readonly number[],
): Promise<T[] | undefined> => {
  const every = accounts ?? [
    0,
    ...database
      .prepare("SELECT id FROM accounts ORDER BY id")
      .all()
      .map(({ id }) => Number(id)),
  ]
  const found: T[] = []
  for (const kind of kinds)
    for (const account of every) {
      const part = await searchVectors(database, model, { kind, account }, query, limit, survivors)
      if (part === undefined) return undefined
      for (const one of part) found.push(one)
    }
  return found
}

/**
 * Whether a search among a known set of rows should read their full vectors itself: at most `MAX_K` of them, as many
 * as the index's widest rescore reads, and exact. A bigger set asks the index first.
 */
export const readsWhole = (vectors: number): boolean => vectors <= MAX_K

/**
 * Whether a filter that keeps `within` of its partitions' `total` rows leaves the index enough to answer `limit`:
 * its widest answer, `MAX_K` candidates, should hold twice the limit of them. A thinner filter would widen the index
 * four times and then scan anyway, so it scans at once.
 */
export const indexPays = (within: number, total: number, limit: number): boolean => within * MAX_K >= 2 * limit * total
