import { CliError } from "@wirecat/cli-base"
import {
  implicitTextTerms,
  type Occur,
  parseLucene,
  type QueryAst,
  type QueryNode,
  walkQuery,
} from "@wirecat/cli-base/query"
import { normalize } from "../store/normalize.js"
import { MESSAGE_PARSING } from "./lucene/types.js"

export const words = (text: string) => normalize(text).match(/[\p{L}\p{N}]+/gu) ?? []
/**
 * `альфа-банк` also as `альфабанк`: people write one name both ways, and the index keeps each as typed. Only letters
 * on both sides of a hyphen, and never a field's value: `date:2026-10-08` is no word.
 */
export const joinedHyphens = (text: string) =>
  (normalize(text).match(/(?<![:\p{L}\p{N}-])\p{L}[\p{L}\p{N}]*(?:-\p{L}[\p{L}\p{N}]*)+/gu) ?? []).map((word) =>
    word.replaceAll("-", ""),
  )
const scaffolding = new Set(
  words(
    "what which how many much who where when is are was were do does did can could should we the a an for of to under from in on at has have сколько какой какая какие какое кто кому кем где когда как что во по на в к с у через ли должен должна нужно идёт идет можно может могут",
  ),
)
const questionWord =
  /\b(?:what|which|how|who|where|when|can|could|should)\b|(?:^|\s)(?:сколько|какой|какая|какие|какое|кто|кому|кем|где|когда|как|что|можно|может|могут|ли)(?:\s|$)/iu
const QUESTION_STARTS = new Set(
  words(
    "what which how who whom whose where when why can could should would did do does is are was were will " +
      "что кто кого кому кем где когда как какой какая какое какие какую каким какого каких почему зачем откуда " +
      "куда сколько ли можно разве чей чья чьё чьи",
  ),
)
const QUESTION_FILLER = new Set(
  words("about any did does why whom whose would will это мы вы я они он она о об про ли"),
)
const LINKING = new Set(
  words(
    "and or but not nor with without this that these those there their they them you your our it its his her all any " +
      "and for into onto over then than also just and при для без над под или либо его её их все всё уже ещё так " +
      "тоже также был была были было будет это эта этот эти там тут",
  ),
)
/** Words that carry no topic of their own: widening one to a prefix (`про*`) finds only noise. */
export const isFunctionWord = (word: string): boolean =>
  scaffolding.has(word) || QUESTION_STARTS.has(word) || QUESTION_FILLER.has(word) || LINKING.has(word)
/**
 * A question's content words — «что решили по цене?» → решили, цене — or null when the text is not a question: it
 * ends with «?» or starts with a question word.
 */
export const questionTerms = (text: string): string[] | null =>
  /\?\s*$/u.test(text) || QUESTION_STARTS.has(words(text)[0] ?? "")
    ? words(text).filter((word) => !scaffolding.has(word) && !QUESTION_STARTS.has(word) && !QUESTION_FILLER.has(word))
    : null

/**
 * Plain text of this many content words is a sentence, searched as a question is: a message rarely holds every word
 * of one, so all of them found nothing for 33 of 36 real questions without a question word (2026-12-10).
 * Three words stay a keyword search that wants them all.
 */
export const SENTENCE_WORDS = 4

/** `sentences` reads plain text of `SENTENCE_WORDS` content words as a question too, whatever its first word. */
export function planQuestion(text: string, strict = false, sentences = false) {
  if (strict)
    return {
      changed: false,
      natural: false,
      queries: [text],
      scope: "",
      terms: words(text),
      rankingTerms: words(text),
      removed: [] as string[],
      aliases: [] as string[],
    }
  const inputAst = parseLucene(text, MESSAGE_PARSING)
  const rawTextual = walkQuery(inputAst.root).filter((node) => node.field === "text" || node.field === "exact")
  const body = rawTextual.map((node) => node.value).join(" ")
  const prefix = words(body).slice(0, 2)
  const questionPrefix =
    [
      "what",
      "which",
      "how",
      "who",
      "where",
      "when",
      "can",
      "could",
      "should",
      "сколько",
      "какои",
      "какая",
      "какие",
      "какое",
      "кто",
      "кому",
      "кем",
      "где",
      "когда",
      "как",
      "что",
      "можно",
      "может",
      "могут",
    ].includes(prefix[0] ?? "") ||
    (["к", "во"].includes(prefix[0] ?? "") && ["кому", "сколько"].includes(prefix[1] ?? ""))
  const natural =
    (questionWord.test(body) && (/\?/u.test(body) || questionPrefix)) ||
    (sentences && words(body).filter((word) => !isFunctionWord(word)).length >= SENTENCE_WORDS)
  let cleaned = text
  if (natural && !text.includes("\\")) {
    const last = rawTextual.at(-1)
    const mark = (last?.span.end ?? 0) - 1
    if (last?.operator === "wildcard" && text[mark] === "?") cleaned = text.slice(0, mark) + text.slice(mark + 1)
  }

  const ast = cleaned === text ? inputAst : parseLucene(cleaned, MESSAGE_PARSING)
  const predicates = walkQuery(ast.root)
  const textual = predicates.filter((p) => p.field === "text" || p.field === "exact")
  const fields = predicates.filter((p) => p.field !== "text" && p.field !== "exact")
  // A `field:value` term's span covers its field; a term inside `field:( … )` covers only its value.
  const scope = fields
    .map((p) => {
      const raw = cleaned.slice(p.span.start, p.span.end)
      return new RegExp(`^${p.field}[:=<>]`, "u").test(raw) ? raw : `${p.field}:${raw}`
    })
    .join(" ")
  const bypass =
    strict ||
    !natural ||
    implicitTextTerms(cleaned).size === 0 ||
    // A quoted single word is how `plainQuery` keeps `10:30` or `HH:MM` literal; it is no phrase the asker wrote.
    textual.some(
      (p) => !(p.operator === "term" || (p.operator === "phrase" && !/\s/u.test(p.value))) || p.field === "exact",
    )
  if (bypass)
    return {
      changed: false,
      natural: false,
      queries: [text],
      scope,
      terms: textual.flatMap((p) => words(p.value)),
      rankingTerms: textual.flatMap((p) => words(p.value)),
      removed: [] as string[],
      aliases: [] as string[],
    }
  const original = textual.flatMap((p) => words(p.value))
  const removed = original.filter((w) => scaffolding.has(w))
  const terms = [...new Set(original.filter((w) => !scaffolding.has(w)))]
  if (!terms.length)
    return {
      changed: false,
      natural: true,
      queries: [text],
      scope,
      terms,
      rankingTerms: original,
      removed,
      aliases: [] as string[],
    }
  const alias = [...terms]
  const changes: string[] = []
  const replace = (from: string[], to: string) => {
    for (let i = 0; i < alias.length; i++)
      if (from.includes(alias[i] ?? "")) {
        changes.push(`${alias[i]} -> ${to}`)
        alias[i] = to
      }
  }
  if (terms.some((w) => ["refund", "euros", "euro", "money", "возврата", "возврат", "евро"].includes(w))) {
    replace(["returned", "refunded", "received"], "refund")
    replace(["вернули", "возвращено", "перечислено"], "возврат")
  }
  if (terms.some((w) => ["log", "logs", "retention", "backup", "логов", "логи", "хранение", "хранения"].includes(w))) {
    replace(["lifetime", "kept", "keep"], "retention")
    replace(["хранятся", "хранят", "хранить", "срок"], "хранение")
  }
  if (terms.includes("service") || terms.includes("build")) replace(["currently", "now"], "current")
  const render = (ws: string[]) => [...new Set(ws)].join(" ") + (scope ? ` ${scope}` : "")
  const queries = [...new Set([render(terms), render(alias)])].slice(0, 2)
  return { changed: true, natural: true, queries, scope, terms, rankingTerms: original, removed, aliases: changes }
}

/**
 * Text as a question is searched. Its own "?" would parse as a one-character wildcard and send it to strict search;
 * the colon of a time or ratio ("22:00", "1:1") would parse as a field and fail the whole search, and
 * escaped it is syntax again, so it splits the numbers. A quoted timestamp keeps its colons.
 */
export const questionText = (text: string) =>
  text
    .replace(/(?<=\p{L})\?(?=\s|$)/gu, "")
    .replace(/"(?:[^"\\]|\\.)*"|(?<=\d):(?=\d)/gu, (found) => (found === ":" ? " " : found))

/** The words a question's partial lookup takes: its content words and the words its aliases stand for. */
export const lookupTerms = (plan: ReturnType<typeof planQuestion>) => [
  ...new Set(plan.terms.concat(plan.aliases.flatMap((alias) => words(alias.split(" -> ")[1] ?? "")))),
]

/** Any of the words, and every field the question names. */
export const anyOfTerms = (terms: string[], scope: string) => `(${terms.join(" OR ")})${scope ? ` ${scope}` : ""}`

/**
 * The partial lookup `search messages --discover` runs, for a store that has no discovery of its own: a question's
 * content words joined by OR, its fields kept. `undefined` when the text is not a question in natural language, so
 * words and query syntax are searched as typed.
 */
export const questionLookup = (text: string, sentences = false): string | undefined => {
  let plan: ReturnType<typeof planQuestion>
  try {
    plan = planQuestion(questionText(text), false, sentences)
  } catch (error) {
    // A query the messages language refuses is not a plain question; the store's own parser answers it.
    if (error instanceof CliError) return undefined
    throw error
  }
  const found = plan.changed ? lookupTerms(plan) : []
  // "how much does it cost?": a word such as "it" holds no topic, and alone it would find nearly every record.
  const content = found.filter((word) => !isFunctionWord(word))
  const terms = content.length ? content : found
  return terms.length ? anyOfTerms(terms, plan.scope) : undefined
}

/**
 * A parsed list query (`tasks list`) read as a question, as `questionLookup` reads text: its typed words, when they make
 * one, become any of its content words, and its fields and the list's defaults stay. Anything else is left as parsed.
 */
type Clause = { occur: Occur; node: QueryNode }

const questionParts = (clause: Clause, typed: string[], kept: Clause[]): boolean => {
  const { node, occur } = clause
  if (!walkQuery(node).some(({ field }) => field === "text")) {
    kept.push(clause)
    return true
  }
  if (occur !== "must") return false
  if (node.kind === "boolean") return node.clauses.every((inner) => questionParts(inner, typed, kept))
  if (!node.implicit || (node.operator !== "term" && node.operator !== "wildcard")) return false
  typed.push(node.value)
  return true
}

export const questionAst = (ast: QueryAst): QueryAst => {
  const typed: string[] = []
  const kept: Clause[] = []
  if (!questionParts({ occur: "must", node: ast.root }, typed, kept)) return ast
  const lookup = typed.length ? questionLookup(typed.join(" ")) : undefined
  if (lookup === undefined) return ast
  const asked = parseLucene(lookup, { defaultField: "text" }).root
  return {
    ...ast,
    root: kept.length
      ? { kind: "boolean", clauses: [{ occur: "must", node: asked }, ...kept], span: ast.root.span }
      : asked,
  }
}
