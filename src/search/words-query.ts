import { CliError } from "@wirecat/cli-base"
import { type ParseOptions, parseLucene, type QueryNode } from "@wirecat/cli-base/query"
import { SEARCH_QUERY } from "./lucene/types.js"
import { isFunctionWord, words as plainWords, questionLookup, questionText } from "./question-plan.js"

/**
 * A query as the sources without a compiler of their own take it (deals, tracker, business records, content posts, CRM
 * files, memories): words or phrases, all of them or any with OR, and those a hit must not hold (`-draft`, `NOT draft`).
 */
export interface WordsQuery {
  words: string[]
  anyWord: boolean
  without: string[]
}

/**
 * The parsed query as plain words. A field other than `fields`, a wildcard other than a word's start, a regex or a
 * group is refused with `refused`, so the caller can name what its source is found by. NOT alone finds nothing to
 * exclude from.
 */
export const wordsQueryOf = (
  root: QueryNode,
  refused: string,
  fields: readonly string[] = ["text", "title"],
): WordsQuery => {
  const clauses = root.kind === "boolean" ? root.clauses : [{ node: root, occur: "must" as const }]
  const words: string[] = []
  const without: string[] = []
  let everyOptional = true
  for (const { node, occur } of clauses) {
    // `valen*` asks for the words a start begins, which these sources find from a plain word already.
    const start =
      node.kind === "predicate" && node.operator === "wildcard" ? /^([\p{L}\p{N}]+)\*$/u.exec(node.value) : null
    if (
      node.kind !== "predicate" ||
      !fields.includes(node.field) ||
      (node.operator !== "term" && node.operator !== "phrase" && !start)
    )
      throw new CliError("validation_error", refused)
    // A title holds "invoice", not the question mark of "invoice?".
    const value = start?.[1] ?? (node.value.replace(/\?+$/u, "") || node.value)
    if (occur === "must_not") without.push(value)
    else {
      words.push(value)
      if (occur !== "should") everyOptional = false
    }
  }
  if (!words.length) throw new CliError("validation_error", "say what to find beside the words a hit must not hold")
  return { words, anyWord: words.length > 1 && everyOptional, without }
}

/**
 * Typed text as `wordsQueryOf` takes it, a question read as every search reads one: any of its content words, without
 * its "?", which would parse as a wildcard.
 */
export const typedWordsQuery = (
  text: string,
  refused: string,
  parsing: Partial<ParseOptions> = {},
  fields?: readonly string[],
): WordsQuery => {
  const question = questionLookup(text) !== undefined
  const found = wordsQueryOf(
    parseLucene(question ? questionText(text) : text, { ...SEARCH_QUERY, ...parsing }).root,
    refused,
    fields,
  )
  if (!question) return found
  const content = found.words.filter((word) => !plainWords(word).every(isFunctionWord))
  return { ...found, words: content.length ? content : found.words, anyWord: true }
}
