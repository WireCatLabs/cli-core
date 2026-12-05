import { CliError } from "@wirecat/cli-base"
import { parseLucene } from "@wirecat/cli-base/query"
import type { WarmEmbedders } from "../embeddings/embed.js"
import { RRF_K } from "../search/fusion.js"
import { meaningWords } from "../search/lucene/meaning-parts.js"
import { SEARCH_QUERY } from "../search/lucene/types.js"
import type { Period } from "../search/question-period.js"
import { isFunctionWord, words as plainWords } from "../search/question-plan.js"
import { type WordsQuery, wordsQueryOf } from "../search/words-query.js"
import type { SearchAllItem, SearchAllRecordItem } from "./search-all.js"

export const QUICK_WORDS_ONLY = "--quick searches words only"

export const RECORD_WORDS_ONLY =
  "people, tags, projects, organizations, memories, posts and tasks are found by the words of their names and text only"

// Every meaning lane asks its model through this, and steps aside to words, as for a model not downloaded.
export const WORDS_ONLY: Pick<WarmEmbedders, "get" | "close"> = {
  get: async () => {
    throw new CliError("not_found", QUICK_WORDS_ONLY, { reason: "search.quick" })
  },
  close: async () => {},
}

/**
 * What a deal or a lead is found by: plain words or phrases, all of them or any with OR, and words a hit must not
 * hold. Anything else is refused, so `search all` skips deals with the reason instead of matching a field they lack.
 */
export const titleWords = (
  text: string,
  refused = "deals and leads are found by the words of their title, company, contacts, activities and field values only",
): WordsQuery => wordsQueryOf(parseLucene(text, SEARCH_QUERY).root, refused)

/** A question finds by any of its words, so «что», «кто» or "the" would match nearly every record. */
export const contentWords = (found: WordsQuery, discover: boolean) => {
  if (!discover) return found
  const content = found.words.filter((word) => !plainWords(word).every(isFunctionWord))
  return content.length ? { ...found, words: content } : found
}

/**
 * What the meaning half embeds: the words and phrases asked for, OR included, as notes take them. `title:` narrows to
 * the title, which a hit by meaning cannot be held to, so such a query is searched by words only.
 */
export const meaningWordsOf = (text: string): string | undefined => {
  try {
    const { root } = parseLucene(text, SEARCH_QUERY)
    const nodes = root.kind === "boolean" ? root.clauses.map(({ node }) => node) : [root]
    if (!nodes.every((node) => node.kind === "predicate" && node.field === "text")) return undefined
    return meaningWords(root) || undefined
  } catch {
    return undefined
  }
}

/**
 * One list for a lane found both ways, as notes and messages fuse theirs: each hit's rank in either list votes, a
 * question's hit voting once; a hit found both ways keeps its words' text and is found by meaning too.
 */
export const fusedLane = (
  byWords: SearchAllRecordItem[],
  byMeaning: { hit: SearchAllRecordItem; score: number }[],
  discover: boolean,
  cosines: Map<string, number>,
): SearchAllRecordItem[] => {
  const fused = new Map<string, { item: SearchAllRecordItem; score: number }>()
  byWords.forEach((item, rank) => {
    fused.set(item.ref, { item, score: 1 / (RRF_K + rank + 1) })
  })
  byMeaning.forEach(({ hit, score }, rank) => {
    cosines.set(hit.ref, score)
    const held = fused.get(hit.ref)
    if (held && !held.item.foundBy.includes("meaning")) held.item.foundBy = [...held.item.foundBy, "meaning"]
    const vote = 1 / (RRF_K + rank + 1)
    if (held && discover) held.score = Math.max(held.score, vote)
    else fused.set(hit.ref, { item: held?.item ?? hit, score: (held?.score ?? 0) + vote })
  })
  return [...fused.values()].sort((a, b) => b.score - a.score).map(({ item }) => item)
}

/**
 * One hit per item, best first: the copies other sign-ins hold of one item (`items` maps a hit's ref to the item, for a
 * provider whose ids name one item across its accounts) join the best-placed one, which names every account and takes
 * the best cosine and every way any was found.
 */
export const oneHitPerItem = (
  ordered: SearchAllRecordItem[],
  cosines: Map<string, number>,
  items: Map<string, string>,
): SearchAllRecordItem[] => {
  const kept = new Map<string, SearchAllRecordItem>()
  for (const hit of ordered) {
    const key = items.get(hit.ref) ?? hit.ref
    const held = kept.get(key)
    if (!held) {
      kept.set(key, hit)
      continue
    }
    held.accounts = [...(held.accounts ?? [held.account]), hit.account]
    held.foundBy = (["words", "meaning"] as const).filter((by) =>
      [held, hit].some(({ foundBy }) => foundBy.includes(by)),
    )
    const cosine = cosines.get(hit.ref)
    if (cosine !== undefined && cosine > (cosines.get(held.ref) ?? Number.NEGATIVE_INFINITY))
      cosines.set(held.ref, cosine)
  }
  return [...kept.values()]
}

/** Passages of one meeting share its `ref`, the reference evidence cites; each is still a hit of its own. */
const hitKey = (item: SearchAllItem): string =>
  item.kind === "meeting" ? `${item.ref}\u0000${item.scope}\u0000${item.id}` : item.ref

// Measured on the benchmark agents' queries: 0.02 to 0.05 raised the totals at both store sizes, 0.07 and up cost
// whole questions (cli-testing performance/search/merge-sources).
export const EVERY_WORD_GAIN = 0.05

/**
 * Every source's hits as one list: each source's best hit first, then every other hit by cosine, then by its rank in
 * its source. Taking turns by rank (MEMO-37) gave each of two sources half of a ten-hit page however weak its hits;
 * one model scores every source, so cosine compares across them. A hit only words found takes the cosine of
 * the hit above it in its source: its source ranked it there, and with none it would follow every hit meaning found.
 * A hit that every word of the query found gains a little over its cosine: holding all the words is evidence the
 * cosine misses, so it passes a hit meaning alone scored only just higher. A question finds by any one word, so its
 * hits gain nothing.
 */
export const oneList = (lists: SearchAllItem[][], cosines: Map<string, number>, everyWord = false): SearchAllItem[] => {
  const place = new Map<string, { item: SearchAllItem; rank: number; cosine: number }>()
  const gain = (item: SearchAllItem) =>
    everyWord && item.foundBy?.some((by) => by !== "meaning") ? EVERY_WORD_GAIN : 0
  for (const list of lists) {
    let above = Number.NEGATIVE_INFINITY
    list.forEach((item, rank) => {
      const key = hitKey(item)
      above = cosines.get(item.ref) ?? above
      const held = place.get(key)
      if (!held || rank < held.rank) place.set(key, { item, rank, cosine: above + gain(item) })
    })
  }
  const head = (rank: number) => Math.min(rank, 1)
  return [...place.values()]
    .sort((a, b) => head(a.rank) - head(b.rank) || b.cosine - a.cosine || a.rank - b.rank)
    .map(({ item }) => item)
}

export const PERIOD_DEPTH = 100
// A month in a question often says when the thing happens, not when it was written: at 0.5 every hit of that month
// passed a booking mail written in June (cli-testing performance/search/ranking-faults).
const PERIOD_BOOST = 0.015

/**
 * A hit dated inside the question's period gains 0.015 over its place, 1 - rank/100, so it passes only the hit right
 * above it: relevance leads, the period breaks near ties. By rank, because only some hits have a cosine to compare.
 * One scale for every page, so paging past the first 100 never reorders what came before.
 */
export const insidePeriodFirst = (ordered: SearchAllItem[], period: Period | undefined): SearchAllItem[] => {
  if (!period) return ordered
  const inside = ({ timestamp }: SearchAllItem) => {
    const at = timestamp === null ? Number.NaN : Date.parse(timestamp)
    return at >= period.from && at < period.to
  }
  return ordered
    .map((item, rank) => ({ item, score: 1 - rank / PERIOD_DEPTH + (inside(item) ? PERIOD_BOOST : 0) }))
    .sort((a, b) => b.score - a.score)
    .map(({ item }) => item)
}
