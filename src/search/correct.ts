import { normalize } from "../store/normalize.js"
import { trigrams } from "./trigrams.js"

/** What correction needs of the store: the vocabulary, never the messages. */
export interface Vocabulary {
  knownTerms(terms: string[]): Promise<Set<string>>
  /** `near`, when given, drops a word before the vocabulary is asked whether it still holds it. */
  termCandidates(
    trigrams: string[],
    lengths: { shortest: number; longest: number },
    near?: (term: string) => boolean,
  ): Promise<{ term: string; docs: number }[]>
}

/** Two-letter words are nearly all filler — en, de, to — and would turn `len` into `en`. */
const SHORTEST_CORRECTION = 3

/** One edit for a word of up to four letters, two above: a short word has few letters to spare. */
export const maxEdits = (word: string): number => (word.length <= 4 ? 1 : 2)

/**
 * Optimal string alignment — Levenshtein plus a swap of two neighbours, the commonest typo — that
 * gives up as soon as the distance passes `max`.
 */
export const editDistance = (a: string, b: string, max: number): number => {
  if (Math.abs(a.length - b.length) > max) return max + 1
  let before = new Array<number>(b.length + 1).fill(0)
  let previous = Array.from({ length: b.length + 1 }, (_, at) => at)
  let current = new Array<number>(b.length + 1).fill(0)
  for (let i = 1; i <= a.length; i++) {
    current[0] = i
    let lowest = i
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      let value = Math.min(
        (previous[j] as number) + 1,
        (current[j - 1] as number) + 1,
        (previous[j - 1] as number) + cost,
      )
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        value = Math.min(value, (before[j - 2] as number) + 1)
      }
      current[j] = value
      lowest = Math.min(lowest, value)
    }
    if (lowest > max) return max + 1
    ;[before, previous, current] = [previous, current, before]
  }
  return previous[b.length] as number
}

/**
 * The nearest of these known words to `word`: the smallest distance wins, then the most frequent, at most five (as
 * the prototype measured, `bench/search/common.ts`). Empty for a word of digits or with no close neighbour.
 */
export const nearestWords = (word: string, candidates: Iterable<{ term: string; docs: number }>): string[] => {
  if (/^\d*$/.test(word)) return []
  const max = maxEdits(word)
  const { shortest, longest } = correctionLengths(word)
  const near: { term: string; docs: number; distance: number }[] = []
  for (const candidate of candidates) {
    if (candidate.term.length < shortest || candidate.term.length > longest) continue
    const distance = editDistance(word, candidate.term, max)
    if (distance <= max) near.push({ ...candidate, distance })
  }
  if (near.length === 0) return []
  const nearest = near.reduce((least, candidate) => Math.min(least, candidate.distance), max)
  return near
    .filter((candidate) => candidate.distance === nearest)
    .sort((a, b) => b.docs - a.docs)
    .slice(0, 5)
    .map((candidate) => candidate.term)
}

/** Whether a known word is close enough to `word` to correct it to. */
export const withinEdits =
  (word: string) =>
  (term: string): boolean =>
    editDistance(word, term, maxEdits(word)) <= maxEdits(word)

/** The lengths a word's corrections may have: `maxEdits` either way, never under `SHORTEST_CORRECTION`. */
export const correctionLengths = (word: string): { shortest: number; longest: number } => ({
  shortest: Math.max(SHORTEST_CORRECTION, word.length - maxEdits(word)),
  longest: word.length + maxEdits(word),
})

/** The words the store does not know, each with its nearest known words (`nearestWords`). */
export const correctWords = async (vocabulary: Vocabulary, words: string[]): Promise<Map<string, string[]>> => {
  const corrections = new Map<string, string[]>()
  const known = await vocabulary.knownTerms(words)
  for (const typed of words) {
    const word = normalize(typed)
    if (known.has(typed) || /^\d*$/.test(word)) continue
    const near = nearestWords(
      word,
      await vocabulary.termCandidates(trigrams(word), correctionLengths(word), withinEdits(word)),
    )
    if (near.length) corrections.set(typed, near)
  }
  return corrections
}
