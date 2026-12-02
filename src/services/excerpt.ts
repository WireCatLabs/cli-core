import { createStemmer, type Stemmer } from "../search/stem.js"
import { fold } from "../store/normalize.js"

/** Words of a query worth finding in a text: no operators, no field names, nothing shorter than three letters. */
export const queryWords = (query: string): string[] =>
  query
    .toLowerCase()
    .split(/\s+/)
    .map((word) =>
      word
        .replace(/^[\p{L}_]+:/u, "")
        .replace(/~\d+$/u, "")
        .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""),
    )
    .filter((word) => word.length > 2 && !["and", "or", "not"].includes(word))

let stemmer: Stemmer | undefined
/** A word's stem by the default stemmers: an excerpt has no store to read the owner's choice from. */
export const stemWord = (word: string): string => {
  stemmer ??= createStemmer()
  return stemmer.stemToken(word)
}

/**
 * Where in `text` the most different words of `query` stand within `span` characters, in any form of their stem
 * («матч» finds «матчем»): the start of the first of them, or `undefined` when the text holds none.
 */
export const densestPlace = (text: string, query: string, span: number): number | undefined => {
  const wanted = new Set(queryWords(query).map(stemWord))
  if (!wanted.size) return undefined
  const found = [...text.matchAll(/[\p{L}\p{N}]+/gu)].flatMap((match) => {
    const stem = stemWord(match[0])
    return wanted.has(stem) ? [{ at: match.index, stem }] : []
  })
  let best: { at: number; count: number } | undefined
  for (const [first, { at }] of found.entries()) {
    const count = new Set(
      found
        .slice(first)
        .filter((one) => one.at < at + span)
        .map(({ stem }) => stem),
    ).size
    if (!best || count > best.count) best = { at, count }
  }
  return best?.at
}

/**
 * About `size` characters of `text` on one line, around the place that holds the most words of `query`, or its start
 * when it holds none: enough to tell a hit apart, a fraction of a whole email.
 */
export const excerpt = (text: string, query: string, size = 240, options: { literal?: boolean } = {}): string => {
  const flat = text.replace(/\s+/g, " ").trim()
  if (flat.length <= size) return flat
  const lower = flat.toLowerCase()
  const literalWords = new Set((query.match(/[\p{L}\p{N}]+/gu) ?? []).map(fold))
  const found = options.literal
    ? [...flat.matchAll(/[\p{L}\p{N}\p{M}]+/gu)]
        .filter((match) => literalWords.has(fold(match[0])))
        .map((match) => match.index)
    : [
        densestPlace(flat, query, Math.floor((size * 2) / 3)) ??
          queryWords(query)
            .map((word) => lower.indexOf(word))
            .filter((index) => index >= 0)
            .reduce((minimum, index) => Math.min(minimum, index), Number.POSITIVE_INFINITY),
      ].filter(Number.isFinite)
  const at = found.reduce((minimum, index) => Math.min(minimum, index), found[0] ?? 0)
  const start = Math.max(0, Math.min(at - Math.floor(size / 3), flat.length - size))
  const end = start + size
  return `${start > 0 ? "…" : ""}${flat.slice(start, end).trim()}${end < flat.length ? "…" : ""}`
}

/** A hit with its excerpt, taken from where the words were found; the text of that place is not passed on. */
export const withExcerpt = <T extends { text: string; matchedText?: string }>(
  { matchedText, ...hit }: T,
  query: string,
): Omit<T, "matchedText"> & { excerpt: string } => ({ ...hit, excerpt: excerpt(matchedText ?? hit.text, query) })
