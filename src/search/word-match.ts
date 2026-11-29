import { fold } from "../store/normalize.js"
import { createStemmer, DEFAULT_STEMMERS, wordStart } from "./stem.js"

/**
 * Word matching over text read into memory, for the stores that keep no stem index: a query word matches a stored word
 * that is the same, one it begins (as `wordStart` allows: a word of 1–2 letters only when it is the whole query, as
 * «с» or "a" begins half the words of any title), or one of the same stem by the default Snowball stemmers.
 */
const TOKEN = /[\p{L}\p{N}\p{M}]+/gu
const stemmer = createStemmer(DEFAULT_STEMMERS, { cacheLimit: 20_000 })
export const stemsOf = (token: string): string[] => stemmer.stemSequences(token).flat()

export type StoredWord = { token: string; literal: string }
/** `start`: the literal also finds the words it begins. */
export type Probe = { literal: string; stems: string[]; start?: boolean }
/** One word of a query clause, with the corrections that may stand for it. */
export type QueryWord = Probe[]

const probeWith = (token: string, alone: boolean): Probe => {
  const literal = fold(token)
  return { literal, stems: stemsOf(token), ...(wordStart(literal, alone) ? { start: true } : {}) }
}
export const probeOf = (token: string): Probe => probeWith(token, false)
/** The probe of a word that is the whole query, so even 1–2 letters find the words they begin. */
export const aloneProbeOf = (token: string): Probe => probeWith(token, true)
export const tokensOf = (text: string): string[] => text.normalize("NFC").toLowerCase().match(TOKEN) ?? []

/** The words of a query as clauses of tokens, each clause once: a phrase or `КТП-630` is one clause of several. */
export const clausesOf = (words: readonly string[]): string[][] => {
  const seen = new Set<string>()
  return words
    .map((word) => tokensOf(word).filter((token) => fold(token)))
    .filter((tokens) => {
      const key = tokens.map(fold).join(" ")
      if (!tokens.length || seen.has(key)) return false
      seen.add(key)
      return true
    })
}

export const wordMatches = (probe: Probe, word: StoredWord, exact: boolean): boolean => {
  if (word.literal === probe.literal) return true
  if (exact) return false
  if (probe.start && word.literal.startsWith(probe.literal)) return true
  // A stem begins its word, so a word that does not start like the stem needs no stemming.
  return (
    probe.stems.some((stem) => word.literal.startsWith(stem.slice(0, 3))) &&
    stemsOf(word.token).some((stem) => probe.stems.includes(stem))
  )
}

/** A clause of several words, `КТП-630` or an e-mail, matches only where they follow each other. */
export const clauseIn = (clause: QueryWord[], words: StoredWord[], exact: boolean): boolean =>
  words.some((_, at) =>
    clause.every((alternatives, offset) => {
      const word = words[at + offset]
      return word !== undefined && alternatives.some((probe) => wordMatches(probe, word, exact))
    }),
  )
