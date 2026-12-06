import { withoutFrontMatter } from "../documents/front-matter.js"
import { isFunctionWord } from "../search/question-plan.js"
import { createStemmer, type Stemmer } from "../search/stem.js"
import { noteIndexText } from "../store/index.js"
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
 * Runs of white space, but not U+FEFF: JavaScript counts that zero-width no-break space as white space, and an agent
 * must still see it marked where someone else wrote it.
 */
const SPACES = /[^\S\uFEFF]+/g

/**
 * About `size` characters of `text` on one line, around the place that holds the most words of `query`, or its start
 * when it holds none: enough to tell a hit apart, a fraction of a whole email.
 */
export const excerpt = (
  text: string,
  query: string,
  size = 240,
  options: { literal?: boolean; whole?: number } = {},
): string => {
  const flat = text.replace(SPACES, " ").trim()
  if (flat.length <= Math.max(size, options.whole ?? 0)) return flat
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

/**
 * A search hit's record up to this long is its own excerpt: the agent reads who, when and what in one line instead of
 * opening it (39 % of an agent's calls were opens in the benchmark of 2026-12-03). Ten such hits stay near 12,000
 * characters, the most one call should print.
 */
export const WHOLE_HIT_CHARS = 1200

const MAX_LINE = 200
const SHORT_LINE = 80
/** As much as a message's or a mail's excerpt holds. */
const MAX_EXCERPT = 240

/** Headings say what the note is, which its title already shows; the excerpt is what it says. */
const bodyLines = (lines: readonly string[]): string[] =>
  lines.filter((line) => line.trim() !== "" && !/^#{1,6}\s/.test(line.trim()))

/** A note's text as one line, front matter and headings left out; `lines` are what it was joined from. */
const noteLines = (text: string): { lines: string[]; flat: string } => {
  const all = withoutFrontMatter(text).split("\n")
  const body = bodyLines(all)
  const lines = body.length ? body : all
  return { lines, flat: lines.join(" ").replace(SPACES, " ").trim() }
}

/** A note hit's excerpt: the whole note when short; else the line holding the query's words, with what follows it. */
export const noteExcerpt = (text: string, query: string): string => {
  const words = queryWords(query)
  const wanted = new Set(words.map(stemWord))
  const wordsIn = (line: string) =>
    new Set((line.match(/[\p{L}\p{N}]+/gu) ?? []).map(stemWord).filter((stem) => wanted.has(stem))).size
  // Its first line too: that line often says what it is and with whom.
  const { lines, flat } = noteLines(text)
  if (flat.length <= WHOLE_HIT_CHARS) return flat
  // The line holding the most of the words, in any form; else the first that holds one as typed.
  const counts = lines.map(wordsIn)
  const most = counts.reduce((best, count) => Math.max(best, count), 0)
  const at = most ? counts.indexOf(most) : lines.findIndex((line) => words.some((w) => line.toLowerCase().includes(w)))
  const from = at >= 0 ? at : lines.findIndex((line) => line.trim() !== "")
  const line = (lines[from] ?? "").trim()
  if (line.length >= SHORT_LINE) return line.slice(0, MAX_LINE)
  // A short line is a heading ("Note: New parking space"): what the note says follows it.
  let excerpt = line
  for (const next of lines.slice(from + 1)) {
    if (excerpt.length >= MAX_EXCERPT) break
    if (next.trim()) excerpt += ` ${next.trim()}`
  }
  return excerpt.slice(0, MAX_EXCERPT)
}

/**
 * A little more than a line: the value a question asks for sits inside the best chunk, and a cut that ends before it
 * sends the agent to open the record (a hit line showed a long document's head 2026-12-05, not the rows it was found by).
 */
export const PASSAGE_CHARS = 320

/** The query's stems that carry a topic: "how", "did" and "the" would make the longest paragraph look best. */
export const contentStems = (query: string): Set<string> =>
  new Set(
    queryWords(query)
      .flatMap((word) => word.match(/[\p{L}\p{N}]+/gu) ?? [])
      .filter((word) => word.length > 2 && !isFunctionWord(word))
      .map(stemWord),
  )

/** Which of `wanted` the text holds, in any form of their stem. */
export const stemsIn = (text: string, wanted: ReadonlySet<string>): Set<string> =>
  new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).map(stemWord).filter((stem) => wanted.has(stem)))

/**
 * A long note found by meaning: the stretch of its best chunk around the query's words, or that chunk's start, instead
 * of the note's head. A short note is whole, as `noteExcerpt` gives it. `range` is an offset into `noteIndexText`.
 */
export const notePassage = (
  note: { title: string | null; text: string },
  range: { start: number; end: number },
  query: string,
  { byWords = false }: { byWords?: boolean } = {},
): string => {
  if (noteLines(note.text).flat.length <= WHOLE_HIT_CHARS) return noteExcerpt(note.text, query)
  const indexed = noteIndexText(note.title, note.text)
  // The text starts after the title, and its front matter is metadata, not what the note says.
  const head = (note.title ? `${note.title}\n\n`.length : 0) + note.text.length - withoutFrontMatter(note.text).length
  const start = Math.max(range.start, head)
  // An enrichment chunk is stored at 0..0, a stretch of no text: the note's own excerpt stands for it.
  const { flat } = noteLines(`\n${indexed.slice(start, range.end)}`)
  if (!flat) return noteExcerpt(note.text, query)
  // A hit the words found too keeps the line that holds them when the best chunk by meaning holds none of them.
  if (byWords && densestPlace(flat, query, PASSAGE_CHARS) === undefined) return noteExcerpt(note.text, query)
  const inner = excerpt(flat, query, PASSAGE_CHARS)
  const before = start > head && !inner.startsWith("…") ? "…" : ""
  const after = range.end < indexed.length && !inner.endsWith("…") ? "…" : ""
  return `${before}${inner}${after}`
}

/** A hit with its excerpt, taken from where the words were found; the text of that place is not passed on. */
export const withExcerpt = <T extends { text: string; matchedText?: string }>(
  { matchedText, ...hit }: T,
  query: string,
): Omit<T, "matchedText"> & { excerpt: string } => ({
  ...hit,
  excerpt: excerpt(matchedText ?? hit.text, query, 240, { whole: WHOLE_HIT_CHARS }),
})
