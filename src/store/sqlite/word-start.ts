import { fold } from "../normalize.js"

/** A trigram index needs three characters: a shorter list search matches the start of a word instead. */
export const SHORT_QUERY = 3

export const isShortQuery = (text: string): boolean => [...text].length < SHORT_QUERY

const wordsOf = (text: string): string[] =>
  fold(text)
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== "")

/**
 * Whether one of the texts has a word starting with each typed word, in any case, accents and `ё` aside: «ан» finds
 * «Анна» and «Иван Андреев», not «Светлана». A query with no letter or digit finds nothing.
 */
export const startsAWord = (typed: string, texts: readonly unknown[]): boolean => {
  const wanted = wordsOf(typed)
  if (wanted.length === 0) return false
  return texts.some((text) => {
    if (typeof text !== "string") return false
    const own = wordsOf(text)
    return wanted.every((word) => own.some((one) => one.startsWith(word)))
  })
}

/** `column IN` the ids found, as one JSON parameter. */
export const idsIn = (column: string, ids: Iterable<number>): { sql: string; param: string } => ({
  sql: `${column} IN (SELECT value FROM json_each(?))`,
  param: JSON.stringify([...new Set(ids)]),
})
