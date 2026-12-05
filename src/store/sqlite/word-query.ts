import { START_LETTERS } from "../../search/stem.js"
import { aloneProbeOf, clausesOf, type Probe, probeOf, type QueryWord } from "../../search/word-match.js"
import { normalize } from "../normalize.js"

/**
 * The words as clauses for `clauseIn`, and the index expression that finds the rows they could match: a word, a word
 * it begins, or a word that begins with its stem. A Snowball stem begins its word, but for the English `y` it turns to
 * `i` (`compani`), so a stem ending in `i` is looked up without it.
 */
export const wordQueryOf = (
  words: readonly string[],
  exact: boolean,
  corrections: ReadonlyMap<string, string[]> = new Map(),
) => {
  const tokens = clausesOf(words)
  const alone = tokens.length === 1 && tokens[0]?.length === 1
  const clauses: QueryWord[][] = tokens.map((clause) =>
    clause.map(
      (token) => corrections.get(normalize(token))?.map(probeOf) ?? [alone ? aloneProbeOf(token) : probeOf(token)],
    ),
  )
  if (!clauses.length) return undefined
  const termOf = ({ literal, stems, start }: Probe) => {
    const terms = new Set([exact || !start ? `"${literal}"` : `"${literal}"*`])
    if (!exact)
      for (const stem of stems) {
        const begins = stem.endsWith("i") ? stem.slice(0, -1) : stem
        if (begins.length >= START_LETTERS) terms.add(`"${begins}"*`)
      }
    return terms.size > 1 ? `(${[...terms].join(" OR ")})` : [...terms].join("")
  }
  const expressions = clauses.map(
    (clause) =>
      `(${clause.map((word) => (word.length > 1 ? `(${word.map(termOf).join(" OR ")})` : termOf(word[0] as Probe))).join(" AND ")})`,
  )
  return { clauses, match: (anyWord: boolean) => expressions.join(anyWord ? " OR " : " AND ") }
}
