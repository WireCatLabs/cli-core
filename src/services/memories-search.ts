import { CliError } from "@wirecat/cli-base"
import { parseLucene, type QueryNode } from "@wirecat/cli-base/query"
import { MEMORY_SCOPES } from "../domain/knowledge.js"
import type { WarmEmbedders } from "../embeddings/embed.js"
import { skipsMeaning } from "../embeddings/engine.js"
import { meaningFloor } from "../embeddings/models.js"
import { RRF_K } from "../search/fusion.js"
import { meaningWords } from "../search/lucene/meaning-parts.js"
import { plainQuery } from "../search/lucene/plain.js"
import { SEARCH_QUERY, searchError } from "../search/lucene/types.js"
import { questionLookup, questionText } from "../search/question-plan.js"
import type { Memory } from "../store/index.js"
import type { MessageStore } from "../store/store.js"
import { meaningModel } from "./meaning-model.js"
import { embedChunks, localModel, type NotesEmbedOptions, withLocal } from "./notes-search.js"

export interface MemoriesQuery {
  limit?: number
  offset?: number
  /** Only the memories about this reference. */
  subject?: string
  /** Only these memories, as a `scope:` in the text says; both must agree. */
  scope?: Memory["scope"]
  /** Every word as written: no stems, no meaning. */
  exact?: boolean
  /** For typing as you go: words only, and a word no memory holds is not read as its nearest spellings. */
  quick?: boolean
  env?: NodeJS.ProcessEnv
  command?: string
  embedders?: Pick<WarmEmbedders, "get">
  timeLimitMs?: number
}

export interface FoundMemory {
  memory: Memory
  foundBy: ("words" | "meaning")[]
  /** The cosine of its nearest piece, when meaning found it. */
  meaningScore?: number
}

export interface MemoriesFound {
  items: FoundMemory[]
  hasMore: boolean
  by: "words" | "words and meaning"
  /** Why meaning was not searched, when it was not. */
  meaningSkipped?: string
}

/** Names `plainQuery` keeps as fields here, so a list's field (`kind:`) is refused by name, not searched as words. */
const FIELDS = new Set(["text", "exact", "body", "scope", "kind", "status", "subject", "project"])
/** How deep each half is read before the two are merged, as notes read theirs. */
const CANDIDATES = 50

/** The query without its one top-level `scope:`, which narrows every hit, found by words or by meaning. */
const scopeOf = (root: QueryNode): { root: QueryNode | undefined; scope?: Memory["scope"] } => {
  const clauses = root.kind === "boolean" ? root.clauses : [{ occur: "must" as const, node: root }]
  let scope: Memory["scope"] | undefined
  const rest = clauses.filter(({ occur, node }) => {
    if (node.kind !== "predicate" || node.field !== "scope") return true
    if (occur !== "must" || scope !== undefined)
      searchError("query.unsupported-placement", node.span, "one scope:, joined to the words by AND")
    const value = node.value.toLowerCase()
    if (!(MEMORY_SCOPES as readonly string[]).includes(value))
      searchError("query.bad-value", node.span, `scope is ${MEMORY_SCOPES.join(" or ")}`)
    scope = value as Memory["scope"]
    return false
  })
  const [only] = rest
  const left =
    rest.length === 0
      ? undefined
      : rest.length === 1 && only?.occur !== "must_not"
        ? only?.node
        : { kind: "boolean" as const, clauses: rest, span: root.span }
  return { root: left, ...(scope === undefined ? {} : { scope }) }
}

const parsed = (text: string, exact: boolean) =>
  scopeOf(parseLucene(text, { ...SEARCH_QUERY, defaultField: exact ? "exact" : "text" }).root)

type MemoriesStore = Pick<MessageStore, "memories" | "vectors">

const nearestMemories = async (
  store: MemoriesStore,
  words: string,
  {
    limit,
    subject,
    scope,
    env,
    command,
    embedders,
  }: Pick<MemoriesQuery, "subject" | "env" | "command" | "embedders"> & { limit: number; scope?: Memory["scope"] },
) => {
  const { model, directory, key, engine } = localModel(await meaningModel(store, env), env, command)
  if (!(await store.memories.embedded(key)))
    throw new CliError("not_found", `no memory has vectors of ${model.id} yet, so only words were matched`)
  const [vector] = await withLocal(
    model,
    directory,
    undefined,
    (embedder) => embedder.embed([words], "query"),
    embedders,
    engine,
  )
  const floor = meaningFloor(key)
  return (
    await store.memories.nearest(key, vector as Float32Array, {
      limit,
      ...(subject === undefined ? {} : { subject }),
      ...(scope === undefined ? {} : { scope }),
    })
  ).filter(({ score }) => score > floor)
}

/**
 * Memories as every other source is searched: the query language's words, word starts, forms, typos, phrases, OR and
 * -word ranked by bm25, a question by any of its content words, and, outside quick and exact, meaning merged with the
 * words by reciprocal rank. One `scope:` narrows both halves.
 */
export const searchMemoriesQuery = async (
  store: MemoriesStore,
  text: string,
  {
    limit = 20,
    offset = 0,
    subject,
    scope: given,
    exact = false,
    quick = false,
    env,
    command,
    embedders,
    timeLimitMs,
  }: MemoriesQuery = {},
): Promise<MemoriesFound> => {
  const query = plainQuery(text, FIELDS)
  const lookup = exact || quick ? undefined : questionLookup(query)
  const asked = parsed(lookup ?? query, exact)
  if (asked.root === undefined)
    throw new CliError("validation_error", "say what to find in the memories beside scope:", {
      reason: "query.missing-value",
    })
  if (given !== undefined && asked.scope !== undefined && given !== asked.scope)
    throw new CliError("validation_error", `the query says scope:${asked.scope} and the search scope:${given}`, {
      reason: "query.conflict",
    })
  const scope = asked.scope ?? given
  const narrow = {
    ...(subject === undefined ? {} : { subject }),
    ...(scope === undefined ? {} : { scope }),
  }
  const window = offset + limit
  let meaningSkipped: string | undefined
  let meaning: { memory: Memory; score: number }[] | undefined
  const plain = parsed(lookup === undefined ? query : questionText(query), exact).root
  const words = plain === undefined ? "" : meaningWords(plain)
  if (exact) meaningSkipped = "--exact searches words as written"
  else if (quick) meaningSkipped = "--quick searches words only"
  else if (words)
    try {
      meaning = await nearestMemories(store, words, {
        ...narrow,
        limit: Math.max(window, CANDIDATES),
        ...(env === undefined ? {} : { env }),
        ...(command === undefined ? {} : { command }),
        ...(embedders === undefined ? {} : { embedders }),
      })
    } catch (error) {
      if (!skipsMeaning(error)) throw error
      meaningSkipped = error.message
    }
  const found = await store.memories.find({
    root: asked.root,
    ...narrow,
    limit: meaning === undefined ? limit : Math.max(window, CANDIDATES),
    offset: meaning === undefined ? offset : 0,
    ...(quick ? { respell: false } : {}),
    ...(timeLimitMs === undefined ? {} : { timeLimitMs }),
  })
  const skipped = meaningSkipped === undefined ? {} : { meaningSkipped }
  if (meaning === undefined)
    return {
      items: found.items.map((memory) => ({ memory, foundBy: ["words"] })),
      hasMore: found.hasMore,
      by: "words",
      ...skipped,
    }
  type Held = FoundMemory & { score: number }
  const ranked = new Map<string, Held>()
  const add = (list: Memory[], half: "words" | "meaning") =>
    list.forEach((memory, rank) => {
      const held = ranked.get(memory.ref) ?? { memory, score: 0, foundBy: [] }
      const vote = 1 / (RRF_K + rank + 1)
      // As notes count it: a question's any-word list holds nearly every memory meaning finds, so it votes once.
      if (half === "meaning" && lookup !== undefined && held.foundBy.includes("words"))
        held.score = Math.max(held.score, vote)
      else held.score += vote
      held.foundBy.push(half)
      ranked.set(memory.ref, held)
    })
  add(found.items, "words")
  add(
    meaning.map(({ memory }) => memory),
    "meaning",
  )
  const cosines = new Map(meaning.map(({ memory, score }) => [memory.ref, score]))
  const ordered = [...ranked.values()].sort((a, b) => b.score - a.score)
  return {
    items: ordered.slice(offset, window).map(({ memory, foundBy }) => {
      const cosine = cosines.get(memory.ref)
      return { memory, foundBy, ...(cosine === undefined ? {} : { meaningScore: cosine }) }
    }),
    hasMore: ordered.length > window || found.hasMore,
    by: "words and meaning",
    ...skipped,
  }
}

/** Embeds memories' pieces as notes' are embedded: same model and key, so search by meaning reads both. */
export const embedMemories = (store: MessageStore, options: NotesEmbedOptions & { command?: string } = {}) =>
  embedChunks(store, store.memories, options)
