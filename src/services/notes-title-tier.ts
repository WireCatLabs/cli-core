import { parseLucene } from "@wirecat/cli-base/query"
import { SEARCH_QUERY } from "../search/lucene/types.js"
import type { Note } from "../store/index.js"
import { normalize } from "../store/normalize.js"
import { type MessageStore, TITLE_CAP, TITLE_TIERS, type TitleTier, WHOLE_WORD_TIERS } from "../store/store.js"

/** The values of a query that is only words and quoted phrases, as typed; `undefined` for any other syntax. */
const plainValues = (query: string): string[] | undefined => {
  let root: ReturnType<typeof parseLucene>["root"]
  try {
    root = parseLucene(`(${query})`, { ...SEARCH_QUERY, defaultField: "text" }).root
  } catch {
    return undefined
  }
  const leaves =
    root.kind === "predicate" ? [root] : root.clauses.map(({ occur, node }) => (occur === "must" ? node : null))
  const values: string[] = []
  for (const leaf of leaves) {
    if (
      leaf?.kind !== "predicate" ||
      leaf.implicit !== true ||
      (leaf.operator !== "term" && leaf.operator !== "phrase")
    )
      return undefined
    values.push(leaf.value)
  }
  return values
}

/**
 * The words of a query that is only words and quoted phrases, or `undefined` when it uses any other syntax
 * (a field, OR, NOT, a wildcard, a regex, a group) or does not parse. Such a query names no title.
 */
export const plainQueryWords = (query: string): string | undefined => {
  const values = plainValues(query)
  const words = values === undefined ? "" : normalize(values.join(" "))
  return words === "" || /["\\]/u.test(words) ? undefined : words
}

/** The words of a plain query as typed, for a trigram index, which keeps titles as written; `undefined` as above. */
export const plainQueryText = (query: string): string | undefined =>
  plainQueryWords(query) === undefined ? undefined : (plainValues(query) ?? []).join(" ")

/** The hits whose title equals the words first; the rest keep their order. */
export const equalTitleFirst = <T extends { note: Note }>(hits: [string, T][], words: string): [string, T][] => {
  const equal = ([, { note }]: [string, T]) => normalize(note.title ?? "") === words
  return [...hits.filter(equal), ...hits.filter((hit) => !equal(hit))]
}

/**
 * The notes and documents whose title or file name holds every 3+ letter piece of the words, kept to
 * those `match` returns (the caller's filter and scope): an equal title first, then whole words, word starts and
 * pieces inside a word, newest first in each. `capped` when a kind gave its most.
 */
export const titleLane = async (
  store: MessageStore,
  text: string,
  { source, exact }: { source: Note["source"] | undefined; exact: boolean },
  match: (refs: string[]) => Promise<Map<string, { note: Note; at: string }>>,
): Promise<{ hits: { ref: string; note: Note; at: string; tier: TitleTier }[]; capped: boolean }> => {
  const kinds = source === "file" ? (["document"] as const) : source === "internal" ? (["note"] as const) : KINDS
  const lists = await Promise.all(
    kinds.map(async (kind) =>
      (await store.titles.holding(kind, text)).map(({ id, tier }) => ({ ref: `${kind}:${id}`, tier })),
    ),
  )
  // `--exact` asks for words as written: a word's start or a piece inside one is not one.
  const held = lists.flat().filter(({ tier }) => !exact || WHOLE_WORD_TIERS.includes(tier))
  const found = await match(held.map(({ ref }) => ref))
  const hits = held
    .flatMap((hit) => {
      const note = found.get(hit.ref)
      return note ? [{ ...hit, ...note }] : []
    })
    .sort((a, b) => TITLE_TIERS.indexOf(a.tier) - TITLE_TIERS.indexOf(b.tier) || b.at.localeCompare(a.at))
  return { hits, capped: lists.some((list) => list.length >= TITLE_CAP) }
}

const KINDS = ["document", "note"] as const

/**
 * A title holding every word whole (equal, as a phrase, apart) comes first, as before: in one column with a long body,
 * bm25 would bury it. A word's start or a piece inside a title ranks below every hit the words found; such
 * a hit the words found too keeps its place, and the rest go after the last word hit, before meaning-only hits.
 */
export const withTitleHits = <T extends { foundBy: string[] }>(
  fused: [string, T][],
  titled: { ref: string; tier: TitleTier; held: T }[],
): [string, T][] => {
  const whole = (tier: TitleTier) => WHOLE_WORD_TIERS.includes(tier)
  const lifted = new Set(titled.filter(({ tier }) => whole(tier)).map(({ ref }) => ref))
  const rest = fused.filter(([ref]) => !lifted.has(ref))
  const found = new Set(rest.map(([ref]) => ref))
  const last = rest.findLastIndex(([, hit]) => hit.foundBy.includes("words"))
  const pairs = (list: typeof titled) => list.map(({ ref, held }): [string, T] => [ref, held])
  return [
    ...pairs(titled.filter(({ tier }) => whole(tier))),
    ...rest.slice(0, last + 1),
    ...pairs(titled.filter(({ tier, ref }) => !whole(tier) && !found.has(ref))),
    ...rest.slice(last + 1),
  ]
}
