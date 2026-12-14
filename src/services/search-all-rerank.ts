import type { MessageStore } from "../store/store.js"
import type { FoundMessage } from "./messages.js"
import {
  mixedOrder,
  pairInput,
  RERANK_DEPTH,
  RERANK_LATE,
  type RerankLane,
  type RerankSkipped,
  replyParent,
  scoredInTime,
} from "./messages-discovery.js"
import { rerankLane } from "./messages-rerank.js"

export type { RerankLane }

/** Whether the reranker reordered `search all`'s first messages, or why it did not. */
export type MessagesRerank = { model: string; scored: number } | { skipped: RerankSkipped }

export interface MessagesReranking {
  /** How many messages the lane reads at least: the reranker's depth, or none when its model is not on disk. */
  depth: number
  order<T extends { ref: string }>(list: T[], hits: readonly FoundMessage[]): Promise<T[]>
  /** The lane's cosines handed out again in the reranked order, so the merge across lanes keeps that order. */
  carry<T extends { ref: string }>(before: T[], after: T[], cosines: Map<string, number>): T[]
  found(): { messagesRerank?: MessagesRerank }
}

/**
 * Each hit's cosine as the merge reads it (its own, or the one above it for a hit only words found), sorted high to
 * low and given back in the new order. The merge across lanes sorts by cosine, so an order set inside the lane alone
 * did not survive it: a reply the reranker put 14th ended 69th (cli-testing #561). The set of cosines against other
 * lanes stays the same.
 */
export const carriedCosines = <T extends { ref: string }>(
  before: T[],
  after: T[],
  cosines: Map<string, number>,
): void => {
  let above = Number.NEGATIVE_INFINITY
  const seen = before.map((item) => {
    above = cosines.get(item.ref) ?? above
    return above
  })
  const sorted = seen.filter(Number.isFinite).sort((a, b) => b - a)
  after.slice(0, sorted.length).forEach((item, i) => {
    cosines.set(item.ref, sorted[i] as number)
  })
}

/**
 * The reranking of `search all`'s messages when the search reads meaning. On 19 real questions where it changed the
 * page, an agent's answer was right in 35 of 38 sessions with it and 14 of 21 without (cli-testing #561). The
 * messages service passes the lane its settings chose, held warm in the MCP server. The per-word check of a search
 * that found nothing passes no meaning lane: it asks only whether a word is held.
 */
export const messagesReranking = (
  request: {
    text: string
    env?: NodeJS.ProcessEnv
    exact?: boolean
    quick?: boolean
    backend?: string
    rerank?: boolean
    signal?: AbortSignal
  },
  store: MessageStore,
  {
    readsMeaning,
    rerank,
    command,
  }: { readsMeaning: boolean; rerank?: RerankLane | null; command?: string | undefined },
): MessagesReranking | undefined => {
  // `null`: the settings turned the reranker off (`search_reranker: off`).
  if (rerank === null || request.rerank === false) return undefined
  if (request.exact || request.quick || request.backend === "server" || !readsMeaning) return undefined
  // A caller that reads no reranker setting (wcat) gets the default model, if it is on disk.
  const lane =
    rerank ??
    rerankLane({ ...(request.env ? { env: request.env } : {}), messenger: { app: command ? { command } : {} } })
  if (!lane) return undefined
  let messagesRerank: MessagesRerank | undefined
  return {
    // A deeper read with nothing to reorder it would change the page for someone who never downloaded the model.
    depth: lane.ready?.() === false ? 0 : RERANK_DEPTH,
    order: async (list, hits) => {
      const done = await rerankedMessages(
        list,
        new Map(hits.map((hit) => [hit.locator, hit])),
        request.text,
        lane,
        store,
        request.signal,
      )
      messagesRerank = done.rerank
      return done.items
    },
    carry: (before, after, cosines) => {
      if (after !== before) carriedCosines(before, after, cosines)
      return after
    },
    found: () => (messagesRerank ? { messagesRerank } : {}),
  }
}

/** The fused messages list with its first hits reordered by the reranker, as `--discover` mixes them. */
export const rerankedMessages = async <T extends { ref: string }>(
  items: T[],
  hits: ReadonlyMap<string, FoundMessage>,
  text: string,
  lane: RerankLane,
  store: MessageStore,
  signal?: AbortSignal,
): Promise<{ items: T[]; rerank?: MessagesRerank }> => {
  if (items.length < 2) return { items }
  const reranker = await lane()
  if ("skipped" in reranker) return { items, rerank: reranker }
  try {
    const head = items.slice(0, RERANK_DEPTH).filter((item) => hits.has(item.ref))
    const passages = await Promise.all(
      head.map(async (item) => {
        const hit = hits.get(item.ref) as FoundMessage
        return pairInput(hit, await replyParent(store, hit))
      }),
    )
    const scores = await scoredInTime(reranker, text, passages, signal)
    if (!scores) return { items, rerank: { skipped: { reason: RERANK_LATE, model: reranker.model } } }
    const own = head.map((_, i) => 1 / (60 + i + 1))
    const read = new Set(head)
    return {
      items: [...mixedOrder(own, scores).map((i) => head[i] as T), ...items.filter((item) => !read.has(item))],
      rerank: { model: reranker.model, scored: head.length },
    }
  } finally {
    await reranker.done()
  }
}
