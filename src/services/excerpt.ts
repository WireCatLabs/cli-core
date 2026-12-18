import { withoutFrontMatter } from "../documents/front-matter.js"
import { type DayWindow, datedLines, lineDays, linesInside } from "../search/content-dates.js"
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

/** Whether a note hit's excerpt is the whole note, as `noteExcerpt` and `notePassage` keep a short one. */
export const shownWhole = (text: string): boolean => noteLines(text).flat.length <= WHOLE_HIT_CHARS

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

/**
 * A long record's snippet: the passage around what was asked, with the lines beside it for context (the heading or
 * table header a value row needs to be read right).
 */
export const LONG_PASSAGE_CHARS = 480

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

/** The most of `wanted` that stand within `span` characters of each other in the text, in any form of their stem. */
export const stemsNear = (text: string, wanted: ReadonlySet<string>, span = SHORT_LINE): number => {
  if (!wanted.size) return 0
  const found = [...text.toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)].flatMap((match) => {
    const stem = stemWord(match[0])
    return wanted.has(stem) ? [{ at: match.index, stem }] : []
  })
  let most = 0
  for (const [first, { at }] of found.entries())
    most = Math.max(
      most,
      new Set(
        found
          .slice(first)
          .filter((one) => one.at < at + span)
          .map(({ stem }) => stem),
      ).size,
    )
  return most
}

/**
 * The line holding the most of `wanted`; of equals, the one whose words are rarest in the record, since a word on
 * every line (the subject's name) tells the lines apart least.
 */
const bestLine = (
  text: string,
  wanted: ReadonlySet<string>,
): { lines: string[]; at: number; rarity: number; rarityOf: (stems: Set<string>) => number } | undefined => {
  if (!wanted.size) return undefined
  const lines = withoutFrontMatter(text)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
  const held = lines.map((line) => stemsIn(line, wanted))
  const linesWith = new Map<string, number>()
  for (const stems of held) for (const stem of stems) linesWith.set(stem, (linesWith.get(stem) ?? 0) + 1)
  const rarityOf = (stems: Set<string>) => [...stems].reduce((sum, stem) => sum + 1 / (linesWith.get(stem) ?? 1), 0)
  let best: { at: number; stems: number; rarity: number } | undefined
  held.forEach((stems, at) => {
    if (!stems.size || /^#{1,6}\s/.test(lines[at] ?? "")) return
    const score = { at, stems: stems.size, rarity: rarityOf(stems) }
    if (!best || score.stems > best.stems || (score.stems === best.stems && score.rarity > best.rarity)) best = score
  })
  return best && { lines, at: best.at, rarity: best.rarity, rarityOf }
}

/** The line, then the lines before and after it in turn while they fit, on one line. */
const aroundLine = (lines: readonly string[], at: number, query: string): string => {
  const line = lines[at] ?? ""
  if (line.length >= LONG_PASSAGE_CHARS) return excerpt(line, query, LONG_PASSAGE_CHARS)
  let first = at
  let last = at
  let size = line.length
  for (let grew = true; grew; ) {
    grew = false
    for (const side of [first - 1, last + 1]) {
      const next = lines[side]
      if (next === undefined || size + next.length + 1 > LONG_PASSAGE_CHARS) continue
      size += next.length + 1
      if (side < first) first = side
      else last = side
      grew = true
    }
  }
  const text = lines
    .slice(first, last + 1)
    .join(" ")
    .replace(SPACES, " ")
  return `${first > 0 ? "…" : ""}${text}${last < lines.length - 1 ? "…" : ""}`
}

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
  const wanted = contentStems(query)
  const line = bestLine(note.text, wanted)
  // The best chunk by meaning is often the record's opening, which names its subject but not the row or line asked
  // for (a fee in a table row at line 30 of 9 KB never showed, 2026-12-06): the line holding more of the asked words wins.
  // Words count by how few lines hold them: a sheet's name stands on every row, so the header rows meaning chose
  // held as many asked words as the discount row and hid it (document:4, 2026-12-07).
  if (line && line.rarity > line.rarityOf(stemsIn(excerpt(flat, query, PASSAGE_CHARS), wanted)))
    return aroundLine(line.lines, line.at, query)
  // A hit the words found too keeps the line that holds them when the best chunk by meaning holds none of them.
  if (byWords && densestPlace(flat, query, PASSAGE_CHARS) === undefined) return noteExcerpt(note.text, query)
  const inner = excerpt(flat, query, LONG_PASSAGE_CHARS)
  const before = start > head && !inner.startsWith("…") ? "…" : ""
  const after = range.end < indexed.length && !inner.endsWith("…") ? "…" : ""
  return `${before}${inner}${after}`
}

/**
 * A long record's lines dated inside the asked period, up to this many characters: a Sheet's rows of that quarter
 * instead of its first rows (0 of 2 such rows showed in the Drive pilot, 2026-12-17). Under wcat's 1,200 per hit.
 */
export const DATED_EXCERPT_CHARS = 1000

/** A record's lines, front matter left out, and the indexes of those with text that are dated inside `window`. */
export const datedLinesOf = (text: string, window: DayWindow): { lines: string[]; inside: number[] } => {
  const lines = withoutFrontMatter(text)
    .split("\n")
    .map((line) => line.replace(SPACES, " ").trim())
  return { lines, inside: linesInside(lines, window).filter((at) => lines[at] !== "") }
}

/**
 * The lines of a long record dated inside `window`, up to `DATED_EXCERPT_CHARS`: those holding more of the query's
 * words first, then the rest in the record's order, and how many more are dated inside it when not all fit.
 * `undefined` when the record is short or no line is dated inside, so the usual excerpt stands. `periodWords`, the
 * question's words that named the period: `undefined` unless a dated line holds another word of the query, so dated
 * lines that hold none do not hide the passage the search matched. Once one does, every dated line stands: a list
 * question needs each row of the period, also one worded unlike the question (1 of a Sheet's 2 rows of the quarter
 * showed on the Drive bench, 2026-12-17).
 */
export const datedExcerpt = (
  text: string,
  window: DayWindow,
  query: string,
  { periodWords }: { periodWords?: readonly string[] } = {},
): string | undefined => {
  if (noteLines(text).flat.length <= WHOLE_HIT_CHARS) return undefined
  const wanted = contentStems(query)
  const dated = datedLinesOf(text, window)
  const { lines, inside } = dated
  if (!inside.length) return undefined
  // Neither a number (the period's year stands in every line dated inside it) nor the month that named the period
  // ("August" in a minutes' dated heading) is an asked word here.
  const naming = contentStems(periodWords?.join(" ") ?? "")
  const worded = new Set([...wanted].filter((stem) => /\p{L}/u.test(stem) && !naming.has(stem)))
  const asked = new Map(inside.map((at) => [at, stemsIn(lines[at] ?? "", worded).size]))
  if (periodWords && ![...asked.values()].some((count) => count > 0)) return undefined
  // More asked words first, then the record's order: also the order they are shown in, so the row a question names
  // leads and the period's other rows follow it.
  const byWords = [...inside].sort((a, b) => (asked.get(b) ?? 0) - (asked.get(a) ?? 0) || a - b)
  const days = datedLines(lines)
  const shownLine = (at: number): string => {
    const whole = lines[at] ?? ""
    // A line dated by the heading above it carries that day: out of the record's order it may stand apart from it.
    const day = lineDays(whole).length ? undefined : days[at]?.find((one) => one >= window.from && one <= window.to)
    // A line longer than the excerpt is cut around the asked words, which may stand past its start.
    const text = whole.length > DATED_EXCERPT_CHARS ? excerpt(whole, query, DATED_EXCERPT_CHARS) : whole
    return day ? `[${day}] ${text}` : text
  }
  const chosen: { at: number; line: string }[] = []
  let size = 0
  for (const at of byWords) {
    const line = shownLine(at)
    if (size + line.length + 3 > DATED_EXCERPT_CHARS) {
      if (chosen.length) continue
      chosen.push({ at, line })
      break
    }
    chosen.push({ at, line })
    size += line.length + 3
  }
  const shown = chosen
    .map(({ at, line }, index) => {
      const previous = chosen[index - 1]?.at
      return index === 0 ? `${at > 0 ? "… " : ""}${line}` : `${previous === at - 1 ? "" : "… "}${line}`
    })
    .join(" ")
  const left = inside.length - chosen.length
  return left > 0 ? `${shown} …(+${left} more lines dated ${window.from}…${window.to}: read the whole record)` : shown
}

/** A hit with its excerpt, taken from where the words were found; the text of that place is not passed on. */
export const withExcerpt = <T extends { text: string; matchedText?: string }>(
  { matchedText, ...hit }: T,
  query: string,
): Omit<T, "matchedText"> & { excerpt: string } => ({
  ...hit,
  excerpt: excerpt(matchedText ?? hit.text, query, 240, { whole: WHOLE_HIT_CHARS }),
})
