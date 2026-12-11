import type { CacheDatabase } from "../driver.js"
import { lanceOf } from "../lance/lance-vectors.js"
import {
  type Candidate,
  firstDepth,
  type IndexFilter,
  MAX_K,
  roundedEnough,
  searchIndex,
  vectorIndexOf,
} from "./vector-index.js"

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
  const lance = lanceOf(database)
  const index = lance ? vectorIndexOf(database, model) : undefined
  if (lance && index?.ready && index.dims === query.length) {
    try {
      const first = firstDepth(limit)
      for (let k = first; ; k = Math.min(MAX_K, k * 4)) {
        const candidates = await lance.knn({ ...index, model }, filter, query, k)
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
