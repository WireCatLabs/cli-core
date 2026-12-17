import { CliError } from "@wirecat/cli-base"
import { parseLucene } from "@wirecat/cli-base/query"
import type { WarmEmbedders } from "../embeddings/embed.js"
import { RRF_K } from "../search/fusion.js"
import { meaningWords } from "../search/lucene/meaning-parts.js"
import { SEARCH_QUERY } from "../search/lucene/types.js"
import type { Period } from "../search/question-period.js"
import { isFunctionWord, words as plainWords } from "../search/question-plan.js"
import { type WordsQuery, wordsQueryOf } from "../search/words-query.js"
import { normalize } from "../store/normalize.js"
import { contentStems, stemsNear } from "./excerpt.js"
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

/** The single words of an all-words query, when it has two to eight of them; none for OR, fields or phrases. */
export const strictWords = (text: string): string[] => {
  try {
    const { words, anyWord, without } = titleWords(text)
    const unique = [...new Set(words)]
    return anyWord ||
      without.length ||
      unique.length < 2 ||
      unique.length > 8 ||
      unique.some((word) => /\s/u.test(word))
      ? []
      : unique
  } catch (error) {
    if (error instanceof CliError) return []
    throw error
  }
}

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
export const oneList = (
  lists: SearchAllItem[][],
  cosines: Map<string, number>,
  everyWord = false,
  query?: string,
  /** Filled with each hit's score in the merge, by ref: what the owner's own slots compare with the page's best. */
  scores?: Map<string, number>,
): SearchAllItem[] => {
  const place = new Map<string, Placed>()
  const gain = (item: SearchAllItem) =>
    everyWord && item.foundBy?.some((by) => by !== "meaning") ? EVERY_WORD_GAIN : 0
  const wanted = query === undefined ? new Set<string>() : contentStems(query)
  const shown = (item: SearchAllItem) => Math.max(stemsNear(item.title ?? "", wanted), stemsNear(item.text, wanted))
  for (const [lane, list] of lists.entries()) {
    let above = Number.NEGATIVE_INFINITY
    // A hit only words found never passes a hit its source ranked above it that words found too: both hold the
    // words, and meaning agrees with the other. A stem match («instalment» for «installer») stood above the version
    // that answered (2026-12-06 replay). Over hits only meaning found it still gains: an exact phrase is evidence.
    let wordsFloor = Number.POSITIVE_INFINITY
    list.forEach((item, rank) => {
      const key = hitKey(item)
      const own = cosines.get(item.ref)
      above = own ?? above
      const cosine = own === undefined ? Math.min(above + gain(item), wordsFloor) : own + gain(item)
      if (gain(item) && Number.isFinite(cosine)) wordsFloor = Math.min(wordsFloor, cosine)
      const held = place.get(key)
      if (!held || rank < held.rank) place.set(key, { item, rank, cosine, lane, words: 0 })
    })
  }
  const placed = [...place.values()]
  // A source's best is measured against the other sources: its own lower hits ranked under it, and the order it
  // gave (words and meaning agreeing over meaning alone) stands.
  const bestOf = new Map<number, number>()
  for (const { lane, cosine } of placed) bestOf.set(lane, Math.max(bestOf.get(lane) ?? cosine, cosine))
  const others = (lane: number) =>
    [...bestOf].reduce(
      (most, [other, cosine]) => (other === lane ? most : Math.max(most, cosine)),
      Number.NEGATIVE_INFINITY,
    )
  const head = ({ rank, cosine, lane }: Placed) => (rank === 0 && leads(cosine, others(lane)) ? 0 : 1)
  const sorted = placed.sort((a, b) => head(a) - head(b) || b.cosine - a.cosine || a.rank - b.rank)
  // Only the head is rearranged, so only its hits are stemmed: a lane reads 100 deep under a named period.
  for (const one of sorted.slice(0, FAIR_DEPTH)) one.words = shown(one.item)
  if (scores)
    for (const { item, cosine } of sorted) scores.set(item.ref, Math.max(cosine, scores.get(item.ref) ?? cosine))
  return fairBlocks(sorted).map(({ item }) => item)
}

/** `words`: the most asked words the hit's title or text shows close together, in any form of their stem. */
type Placed = { item: SearchAllItem; rank: number; cosine: number; lane: number; words: number }

/**
 * How far under the list's best cosine a source's best hit may be and still lead the page, and how close another
 * kind's hit must come to take a slot from a kind past its share. On 2026-12-05 a standing order and an unrelated
 * event led a survey query only because each was its source's best (wcat-3.10.31-failures, crowded first page).
 */
export const LEAD_MARGIN = 0.1

/** A kind's share of each block of `FAIR_BLOCK` hits while other kinds still have hits near enough. */
export const KIND_SHARE = 3
export const FAIR_BLOCK = 10
/**
 * How much of the list's head the fair order rearranges. Every lane reads at least this deep (`searchAll`), so the
 * first pages are cut from the same head whatever the offset; past it the order is left as merged.
 */
export const FAIR_DEPTH = 30

/** A source's best leads when it is near the best cosine, or when its source gives no cosine to compare. */
const leads = (cosine: number, best: number) => cosine === Number.NEGATIVE_INFINITY || cosine >= best - LEAD_MARGIN

/**
 * One meeting's passages count as one thing toward its kind's share: a long call shows several passages (at most
 * `MOST_HITS_PER_MEETING`) without pushing other meetings off the page.
 */
const thingOf = (item: SearchAllItem) => (item.kind === "meeting" ? `meeting:${item.meetingId}` : item.ref)

/** A share of a block like a kind's: mails one sender sends again and again under one subject. */
export const TEMPLATE_SHARE = 2

/**
 * One sender's mails under one subject ("Your payment summary", a notice) are one template: they took 249 slots of
 * 555 benchmark pages beyond the first of each (stage1-misses, 2026-12-07) and pushed other records off page one.
 */
const templateOf = (item: SearchAllItem): string | undefined => {
  if (item.kind !== "mail" || !("email" in item) || !item.email?.from?.address || !item.title) return undefined
  return `template\u0000${item.email.from.address.toLowerCase()}\u0000${normalize(item.title)}`
}

/**
 * The head of the list in blocks of ten, each kind holding at most three things of a block while another kind has a
 * hit within `LEAD_MARGIN` of the one it would push down; what waits fills the block's end, or leads the next.
 * Documents had taken six of ten lines and left the mail that answered on page two (wcat-3.10.31-failures,
 * 2026-12-05). A hit with no cosine (its lane had no model) has no distance to measure, so it neither waits nor
 * makes another wait, as before. A hit never waits for one that shows fewer of the asked words close together: a
 * one-line message saying "camp credit" waited behind card payments to a camp and payment notices with the two words
 * a paragraph apart, from rank 6 to 11 (2026-12-07).
 */
export const fairBlocks = (ordered: Placed[]): Placed[] => {
  const out: Placed[] = []
  let rest = ordered.slice(0, FAIR_DEPTH)
  while (rest.length) {
    const block: Placed[] = []
    const things = new Map<string, Set<string>>()
    const over = (group: string, thing: string, share: number) => {
      const held = things.get(group)
      return held !== undefined && !held.has(thing) && held.size >= share
    }
    const full = (item: SearchAllItem) => {
      const template = templateOf(item)
      return (
        over(item.kind, thingOf(item), KIND_SHARE) ||
        (template !== undefined && over(template, thingOf(item), TEMPLATE_SHARE))
      )
    }
    const waiting: Placed[] = []
    const later: Placed[] = []
    for (const [index, one] of rest.entries()) {
      if (block.length >= FAIR_BLOCK) {
        later.push(one)
        continue
      }
      const thing = thingOf(one.item)
      const template = templateOf(one.item)
      if (Number.isFinite(one.cosine) && full(one.item)) {
        const rival = rest
          .slice(index + 1)
          .some(
            ({ item, cosine, words }) =>
              (item.kind !== one.item.kind || templateOf(item) !== template) &&
              !full(item) &&
              words >= one.words &&
              cosine >= one.cosine - LEAD_MARGIN,
          )
        if (rival) {
          waiting.push(one)
          continue
        }
      }
      block.push(one)
      for (const group of [one.item.kind, template])
        if (group !== undefined) things.set(group, (things.get(group) ?? new Set()).add(thing))
    }
    const room = FAIR_BLOCK - block.length
    for (const one of [...block, ...waiting.slice(0, room)]) out.push(one)
    rest = [...waiting.slice(room), ...later]
  }
  for (const one of ordered.slice(FAIR_DEPTH)) out.push(one)
  return out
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
  // A document whose lines are dated inside the period (a Sheet's rows) is inside it, whenever it was last edited.
  const inside = (item: SearchAllItem) => {
    if (item.kind !== "meeting" && item.datedInside) return true
    const at = item.timestamp === null ? Number.NaN : Date.parse(item.timestamp)
    return at >= period.from && at < period.to
  }
  return ordered
    .map((item, rank) => ({ item, score: 1 - rank / PERIOD_DEPTH + (inside(item) ? PERIOD_BOOST : 0) }))
    .sort((a, b) => b.score - a.score)
    .map(({ item }) => item)
}
