import { correctWords } from "../../search/correct.js"
import type { ResolvedNode, ResolvedPredicate } from "../../search/lucene/resolved.js"
import { normalize } from "../normalize.js"
import type { StoreContext } from "./open.js"
import { vocabularyOver, type WordTables } from "./words.js"

const typed = (node: ResolvedNode): node is ResolvedPredicate =>
  node.kind === "predicate" &&
  node.field === "text" &&
  node.operator === "term" &&
  /^[\p{L}\p{N}]{3,}$/u.test(normalize(node.value))

const wordsOf = (node: ResolvedNode, negated = false): string[] =>
  node.kind === "boolean"
    ? node.clauses.flatMap(({ occur, node: inner }) => wordsOf(inner, negated || occur === "must_not"))
    : !negated && typed(node)
      ? [normalize(node.value)]
      : []

/**
 * The query with each word no text of `tables` holds, whole or as a word's start, read as its nearest spellings, as
 * messages and memories read it. A word to leave out stays as typed: a guess must never hide a hit.
 */
export const respelledQuery = async (
  context: Pick<StoreContext, "database">,
  root: ResolvedNode,
  tables: WordTables,
): Promise<ResolvedNode> => {
  const words = [...new Set(wordsOf(root))]
  if (!words.length) return root
  const corrections = await correctWords(vocabularyOver(context, tables), words)
  if (!corrections.size) return root
  const respell = (node: ResolvedNode, negated = false): ResolvedNode => {
    if (node.kind === "boolean")
      return {
        ...node,
        clauses: node.clauses.map(({ occur, node: inner }) => ({
          occur,
          node: respell(inner, negated || occur === "must_not"),
        })),
      }
    const fixes = !negated && typed(node) ? corrections.get(normalize(node.value)) : undefined
    if (!fixes) return node
    return {
      kind: "boolean",
      clauses: fixes.map((value) => ({ occur: "should" as const, node: { ...node, field: "exact", value } })),
      span: node.span,
    }
  }
  return respell(root)
}

/** The nearest spellings of each typed word no text of `tables` holds, whole or as a start; none under `exact`. */
export const respelledWords = async (
  context: Pick<StoreContext, "database">,
  words: readonly string[],
  tables: WordTables,
  exact: boolean,
): Promise<Map<string, string[]>> => {
  const plain = [...new Set(words.map(normalize).filter((word) => /^[\p{L}\p{N}]{3,}$/u.test(word)))]
  return exact || !plain.length ? new Map() : correctWords(vocabularyOver(context, tables), plain)
}
