import { CliError, type KeyringStore } from "@wirecat/cli-base"
import { parseLucene, type QueryNode, timezoneOf } from "@wirecat/cli-base/query"
import { type Deadline, deadlineMargin } from "../background/budget.js"
import { INTERNAL_NOTES, isImportedProvider } from "../domain/providers.js"
import { normalizeTag } from "../domain/tags.js"
import {
  defaultThreads,
  type Embedder,
  isTextModelInstalled,
  openEmbedder,
  openHeldEmbedder,
  textModelsDirectory,
  type WarmEmbedders,
} from "../embeddings/embed.js"
import { type EngineContext, modelRetry } from "../embeddings/engine.js"
import { chosenTextModel, meaningFloor, type TextModel, textModel, vectorModelKey } from "../embeddings/models.js"
import type { PictureEmbedder } from "../images/picture/embedder.js"
import { DEFAULT_IMAGE_MODEL, imageModel } from "../images/picture/models.js"
import type { AppIdentity } from "../ports/app.js"
import { entriesOfList, fitting, type SkippedSource, sourceOf } from "../search/account-list.js"
import { RRF_K } from "../search/fusion.js"
import { OWNER_NOTES } from "../search/groups.js"
import { fieldsOfQuery as fieldsOf, meaningWords } from "../search/lucene/meaning-parts.js"
import { plainQuery } from "../search/lucene/plain.js"
import { validateFields } from "../search/lucene/registry.js"
import { hasStems, type ResolvedNode } from "../search/lucene/resolved.js"
import { isQueryLimit, SEARCH_QUERY } from "../search/lucene/types.js"
import { questionLookup, questionText } from "../search/question-plan.js"
import { createStemmer, DEFAULT_STEMMERS, type Stemmer } from "../search/stem.js"
import { type SearchTotal, TOTAL_CAP, totalOf } from "../search/total.js"
import type { Link, NearestNote, Note, NoteHit } from "../store/index.js"
import type { AccountKey, EnrichmentSubject, MessageStore, StoredAccount } from "../store/store.js"
import { openPictureEmbedderFor } from "./document-pictures.js"
import { documentSource, noteAuthor } from "./document-source.js"
import { type EnrichOptions, type EnrichRun, enrichRecords } from "./enrichment.js"
import { datedExcerpt, datedLinesOf, noteExcerpt, notePassage, shownWhole } from "./excerpt.js"
import { meaningModel, retireMovedVectors } from "./meaning-model.js"
import { dateResolution, excerptWindow } from "./notes-dates.js"
import { equalTitleFirst, plainQueryText, plainQueryWords, titleLane, withTitleHits } from "./notes-title-tier.js"
import { PICTURE_FLOOR, plainWords } from "./pictures.js"
import { groupLockOf, listContextOf } from "./search-kind.js"

export interface NotesSearchRequest {
  text: string
  limit: number
  offset?: number
  /** Every word as written: no stems. */
  exact?: boolean
  /** For typing as you go: a word no note holds is not read as its nearest spellings. */
  quick?: boolean
  newest?: boolean
  /** Every folder when unset: a notes folder is a place the owner keeps notes, not someone else's account. */
  folderIds?: string[]
  withInternal?: boolean
  source?: Note["source"]
  /** For `date:` — the zone a bare day is read in. */
  timezone?: string
  signal?: AbortSignal
  timeLimitMs?: number
}

/**
 * Text in the query language messages use, parsed for a store search: `date:` read in `timezone`, and the store's
 * stemmer when a word is stemmed.
 */
export const storeQuery = async (
  store: MessageStore,
  text: string,
  { exact, timezone }: { exact?: boolean; timezone?: string } = {},
): Promise<{ root: ResolvedNode; stemmer?: Stemmer }> => resolvedQuery(store, parsedQuery(text, exact), timezone)

const parsedQuery = (text: string, exact?: boolean): QueryNode =>
  validateFields(parseLucene(text, { ...SEARCH_QUERY, defaultField: exact ? "exact" : "text" })).root

const resolvedQuery = async (
  store: MessageStore,
  root: QueryNode,
  timezone: string | undefined,
): Promise<{ root: ResolvedNode; stemmer?: Stemmer }> => {
  const ast = { root }
  const zone = timezoneOf(timezone)
  const resolve = (node: QueryNode): ResolvedNode => {
    if (node.kind === "boolean")
      return { ...node, clauses: node.clauses.map(({ occur, node }) => ({ occur, node: resolve(node) })) }
    if (node.field !== "date") return node
    return { ...node, resolution: dateResolution(node, zone) }
  }
  const stemmers = hasStems(ast.root) ? await store.searchIndex.stemmers() : undefined
  if (stemmers === null)
    throw new CliError(
      "validation_error",
      "the store asks for stemmers this tool does not know — upgrade this tool, or search exact forms with --exact",
      { reason: "stemmer.unknown" },
    )
  return {
    root: resolve(ast.root),
    ...(hasStems(ast.root) ? { stemmer: createStemmer(stemmers ?? DEFAULT_STEMMERS) } : {}),
  }
}

/** A notes search in the query language messages use, for `search notes` and `search all` to call. */
export const searchNotesQuery = async (
  store: MessageStore,
  request: NotesSearchRequest,
): Promise<{ items: NoteHit[]; hasMore: boolean }> => {
  if (!request.text.trim()) throw new CliError("validation_error", "say what to find in the notes")
  const { root, stemmer } = await storeQuery(store, request.text, request)
  return store.notes.search({
    root,
    limit: request.limit,
    ...(request.offset === undefined ? {} : { offset: request.offset }),
    ...(request.newest ? { newest: true } : {}),
    ...(request.folderIds ? { folderIds: request.folderIds } : {}),
    ...(request.withInternal ? { withInternal: true } : {}),
    ...(request.source ? { source: request.source } : {}),
    ...(request.signal ? { signal: request.signal } : {}),
    ...(request.timeLimitMs === undefined ? {} : { timeLimitMs: request.timeLimitMs }),
    ...(stemmer ? { stemmer } : {}),
    ...(request.quick ? { respell: false } : {}),
  })
}

export interface NotesEmbedOptions {
  /** A local text model by id; the one `models use` chose, as conversations use, when absent. */
  model?: string
  /** How many chunks this run embeds at most; the next run continues. */
  maxChunks?: number
  env?: NodeJS.ProcessEnv
  threads?: number
  /** Whose keyring entry holds the enrichment provider's key; without it only the environment's key is read. */
  app?: AppIdentity
  keyring?: KeyringStore
  /** Tests give a fake model here; nothing in the suite reaches a provider. */
  enrichWith?: Pick<EnrichOptions, "adapters" | "fetch" | "key" | "batchMs">
  /** The run's hard limit: the run stops between batches before it, less its margin, as a sync's last step does. */
  deadline?: Deadline
  signal?: AbortSignal
}

export interface NotesEmbedded {
  model: string
  embedded: number
  /** Chunks still without a vector, when `maxChunks` stopped the run, or records still to enrich. */
  left: boolean
  /** The run stopped early to end in time, or was cancelled; the next run goes on. */
  stopped?: "deadline" | "cancelled"
  /** The chunks still without a vector, when the store can count them: 0 means every chunk is found by meaning. */
  remaining?: number
  /** Records left out because one alone is over the text read budget (a very long meeting transcript). */
  tooLong?: number
  /** What the owner's enrichment did first; absent when it is off. */
  /** The run, or `failed` with no counts when enrichment threw before it could count. */
  enrichment?:
    | Exclude<EnrichRun, { status: "off" }>
    | { status: "failed"; reason: string; reason_id: "enrichment.error" }
}

/** Chunks one batch embeds: one short transaction writes each, as for conversations. */
const NOTE_BATCH = 8

/** `command` is given only by a tool that has `models download`; any other gets the tools that do. */
const downloadHint = (model: string, command: string | undefined) =>
  command === undefined
    ? `install it with a WireCat CLI that has \`models download\` (tg, max or wa); they share the model folder`
    : `\`${command} models download ${model}\``

export const localModel = (
  choice: string | undefined,
  env: NodeJS.ProcessEnv | undefined,
  command: string | undefined,
) => {
  const model = textModel(choice ?? chosenTextModel(env).id, env)
  const directory = textModelsDirectory(env)
  if (!isTextModelInstalled(model, directory))
    throw new CliError("not_found", `${model.id} is not downloaded — ${downloadHint(model.id, command)}`, {
      reason: "model.not-downloaded",
      model: model.id,
    })
  const engine: EngineContext = { ...(env ? { env } : {}), retry: modelRetry(model.id, command) }
  return { model, directory, key: vectorModelKey(model), engine }
}

export const withLocal = async <T>(
  model: TextModel,
  directory: string,
  threads: number | undefined,
  work: (embedder: Embedder) => Promise<T>,
  shared?: Pick<WarmEmbedders, "get">,
  engine?: EngineContext,
): Promise<T> => {
  const options = { threads: threads ?? defaultThreads(), ...(engine ? { engine } : {}) }
  if (shared) return work(await shared.get(vectorModelKey(model), () => openHeldEmbedder(model, directory, options)))
  const embedder = await openEmbedder(model, directory, options)
  try {
    return await work(embedder)
  } finally {
    await embedder.close()
  }
}

/**
 * Embeds the notes' chunks that have no vector of the model yet, with the same model, prefixes and key
 * as conversations, so a chunk whose text a conversation shares is embedded once. A missing model is
 * an error naming the download command; nothing is downloaded.
 */
/** When a run with this deadline stops: its margin before the end, as the word index after a sync does. */
export const stopsAt = (deadline: Deadline | undefined) =>
  deadline ? deadline.endsAt - deadlineMargin(deadline) : Number.POSITIVE_INFINITY

export const embedChunks = async (
  store: MessageStore,
  source: Pick<
    MessageStore["notes"] | MessageStore["calendar"] | MessageStore["tracker"] | MessageStore["content"],
    "chunksToEmbed"
  > & {
    chunksLeft?(model: string): Promise<number>
  },
  {
    model: choice,
    maxChunks = Number.POSITIVE_INFINITY,
    env,
    threads,
    command,
    deadline,
    signal,
  }: NotesEmbedOptions & {
    command?: string
  } = {},
): Promise<NotesEmbedded> => {
  const { model, directory, key, engine } = localModel(choice, env, command)
  // A run that leaves nothing of the default to embed ends a move from an earlier default, if one is under way.
  const finished = async () => {
    if (choice === undefined) await retireMovedVectors(store, env)
  }
  if ((await source.chunksToEmbed(key, { limit: 1 })).length === 0) {
    await finished()
    return { model: model.id, embedded: 0, left: false, ...(source.chunksLeft ? { remaining: 0 } : {}) }
  }
  const until = stopsAt(deadline)
  const stopped = (slowest: number) =>
    signal?.aborted ? ("cancelled" as const) : Date.now() + slowest >= until ? ("deadline" as const) : undefined
  const stop = async (embedded: number, why: "deadline" | "cancelled"): Promise<NotesEmbedded> => {
    const remaining = await source.chunksLeft?.(key)
    return { model: model.id, embedded, left: true, stopped: why, ...(remaining === undefined ? {} : { remaining }) }
  }
  // Loading the model alone takes seconds.
  const early = stopped(0)
  if (early) return stop(0, early)
  return withLocal(
    model,
    directory,
    threads,
    async (embedder) => {
      let embedded = 0
      let after: string | undefined
      let slowest = 0
      while (embedded < maxChunks) {
        const started = Date.now()
        const batch = await source.chunksToEmbed(key, {
          limit: Math.min(NOTE_BATCH, maxChunks - embedded),
          ...(after === undefined ? {} : { after }),
        })
        // Nothing left is done, even at the deadline.
        if (batch.length === 0) break
        const why = stopped(slowest)
        if (why) return stop(embedded, why)
        after = batch.at(-1)?.hash
        const vectors = await embedder.embed(
          batch.map(({ text }) => text),
          "passage",
        )
        await store.vectors.saveVectors(
          key,
          model.dims,
          batch.map(({ hash }, index) => ({ hash, vector: vectors[index] as Float32Array })),
        )
        embedded += batch.length
        slowest = Math.max(slowest, Date.now() - started)
      }
      const left = (await source.chunksToEmbed(key, { limit: 1, ...(after === undefined ? {} : { after }) })).length > 0
      const remaining = left ? await source.chunksLeft?.(key) : 0
      if (!left) await finished()
      return { model: model.id, embedded, left, ...(remaining === undefined ? {} : { remaining }) }
    },
    undefined,
    engine,
  )
}

/**
 * With enrichment on, the records of these types are enriched before their chunks are embedded, so the same run
 * embeds the new text. A failed enrichment never fails the embed; it is reported and the next run tries again.
 */
const enrichedFirst = async (
  store: MessageStore,
  types: readonly EnrichmentSubject[],
  options: NotesEmbedOptions & { command?: string },
  embed: () => Promise<NotesEmbedded>,
): Promise<NotesEmbedded> => {
  let enrichment: NotesEmbedded["enrichment"]
  try {
    const run = await enrichRecords(store, {
      env: options.env ?? process.env,
      narrow: { types },
      ...(options.app ? { app: options.app } : {}),
      ...(options.keyring ? { keyring: options.keyring } : {}),
      ...options.enrichWith,
      ...(options.deadline ? { deadline: options.deadline } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    })
    if (run.status !== "off") enrichment = run
  } catch (error) {
    enrichment = {
      status: "failed",
      reason: error instanceof Error ? error.message : "enrichment failed",
      reason_id: "enrichment.error",
    }
  }
  let embedded: NotesEmbedded
  try {
    embedded = await embed()
  } catch (error) {
    // A missing model must not hide what was already sent and paid for.
    if (enrichment && error instanceof CliError)
      throw new CliError(error.code, error.message, { ...error.details, enrichment })
    throw error
  }
  if (!enrichment) return embedded
  // A run that enriched nothing for lack of time would only repeat itself: it is not `left` to run again.
  const more = enrichment.status !== "failed" && enrichment.left > 0 && enrichment.enriched > 0
  return { ...embedded, left: embedded.left || more, enrichment }
}

export const embedNotes = (store: MessageStore, options: NotesEmbedOptions & { command?: string } = {}) =>
  enrichedFirst(store, ["document", "note"], options, () => embedChunks(store, store.notes, options))

/** Embeds calendar events' pieces as notes' are embedded; the occurrences of a series share one vector. */
export const embedEvents = (store: MessageStore, options: NotesEmbedOptions & { command?: string } = {}) =>
  embedChunks(store, store.calendar, options)

/** Embeds mail's chunks as notes' are embedded: same model and key, so search by meaning reads both. */
export const embedMail = (store: MessageStore, options: NotesEmbedOptions & { command?: string } = {}) =>
  enrichedFirst(store, ["email"], options, () => embedChunks(store, store.mail, options))

/** Notes nearest in meaning to the query, best first; only notes already embedded can be found. */
export const nearestNotes = async (
  store: MessageStore,
  query: string,
  options: NearestOptions,
): Promise<NearestNote[]> => {
  const { key, vector, floor } = await queryVector(store, query, options)
  const nearest = await store.notes.nearest(key, vector, {
    limit: options.limit,
    ...(options.folderIds ? { folderIds: options.folderIds } : {}),
    ...(options.withInternal ? { withInternal: true } : {}),
    ...(options.source ? { source: options.source } : {}),
  })
  return nearest.filter(({ score }) => score > floor)
}

export type NearestOptions = Omit<NotesEmbedOptions, "maxChunks"> & {
  limit: number
  folderIds?: string[]
  withInternal?: boolean
  source?: Note["source"]
  command?: string
  /** The search's own, when another part of it loads the same model. */
  embedders?: Pick<WarmEmbedders, "get">
}

const queryVector = async (
  store: MessageStore,
  query: string,
  { model: choice, folderIds, withInternal, source, env, threads, command, embedders }: Omit<NearestOptions, "limit">,
): Promise<{ key: string; vector: Float32Array; floor: number }> => {
  if (!query.trim()) throw new CliError("validation_error", "say what to find in the notes")
  const { model, directory, key, engine } = localModel(choice ?? (await meaningModel(store, env)), env, command)
  const scope = {
    ...(folderIds ? { folderIds } : {}),
    ...(withInternal ? { withInternal: true } : {}),
    ...(source ? { source } : {}),
  }
  if (!(await store.notes.embedded(key, scope)))
    throw new CliError("not_found", `nothing searched here has vectors of ${model.id} yet, so only words were matched`)
  const [vector] = await withLocal(
    model,
    directory,
    threads,
    (embedder) => embedder.embed([query], "query"),
    embedders,
    engine,
  )
  return { key, vector: vector as Float32Array, floor: meaningFloor(key) }
}

/**
 * The notes of `refs` nearer in meaning than the model's floor, best first: all of them, or the index's best `limit`,
 * so exactly `limit` may be cut.
 */
const nearestAmong = async (store: MessageStore, query: string, refs: string[], options: NearestOptions) => {
  const { key, vector, floor } = await queryVector(store, query, options)
  return (await store.notes.scoreNotes(key, vector, refs, options.limit)).filter(({ score }) => score > floor)
}

export interface FoundNote {
  kind?: "document" | "note"
  provider?: string
  account?: string
  url?: string
  ref: string
  source: Note["source"]
  folder_id: string | null
  /** The note's path inside its folder; `null` for a note written in memo. */
  path: string | null
  title: string | null
  /** The time `date:` reads: a Drive document's edit time when the store has one, else when the store's copy changed. */
  updated_at: string
  /** Who wrote it, from its front matter's `author:`. */
  author?: string
  /** The whole note when short; else its lines dated in the period asked, or the line holding a query word. */
  excerpt: string
  /** The whole text's length in characters, when the excerpt is only a part of it. */
  text_length?: number
  /** Lines dated inside the query's `date:` window or the period asked (a Sheet's rows), when any are. */
  dated_inside?: number
  links: { to: Link["to"]; target_text: Link["targetText"]; kind: Link["kind"]; anchor: Link["anchor"] }[]
  /** Which halves of the search found it. */
  found_by: ("title" | "words" | "meaning")[]
  /** The cosine of the nearest chunk, when meaning found it: comparable with other records under the same model. */
  meaning_score?: number
}

export interface LinkedRecord {
  /** `person:…`, `note:…`, `entity:…`, or `null` while the name written in the notes matches nobody yet. */
  ref: string | null
  name: string | null
  /** How many of the notes found link it. */
  notes: number
}

export interface NotesFound {
  query: string
  tag?: string
  filter?: string
  /** Words and word stems always; meaning too when the model is there and the query is not exact. */
  by: "words" | "words and meaning"
  /** Why meaning was not searched, when it was not. */
  meaning_skipped?: string
  items: FoundNote[]
  /** How many notes match the query, every page together, as Elasticsearch's `hits.total`. */
  total?: SearchTotal
  hasMore: boolean
  nextOffset?: number
  /** What the notes found link to, most linked first. */
  linked: LinkedRecord[]
  /** Documents whose picture is nearest the words, best first; only when `pictures` was asked for. Never in `hits`. */
  pictures?: { ref: string; score: number }[]
  /** Why pictures were asked for and none were searched. */
  pictures_skipped?: string
}

export interface NotesQuery extends Pick<NotesSearchRequest, "timezone" | "timeLimitMs"> {
  limit?: number
  offset?: number
  tag?: string
  /** A query in the same language that every hit must also match, as the query's own fields are. */
  filter?: string
  folderIds?: string[]
  /** With `folderIds`, the notes written in memo too: one ranked list, so `offset` pages it. */
  withInternal?: boolean
  source?: Note["source"]
  exact?: boolean
  /** For typing as you go: a word no note holds is not read as its nearest spellings. */
  quick?: boolean
  /**
   * A question typed as a sentence finds what holds some of its content words, as every search does: true unless
   * false is passed, and never with `exact` or `quick`.
   */
  discover?: boolean
  env?: NodeJS.ProcessEnv
  /** The tool's command, named in the hint when the model is missing. */
  command?: string
  /** The search's own models, when another part of it loads the same one. */
  embedders?: Pick<WarmEmbedders, "get">
  /** Adds `pictures`, the documents whose picture the plain words describe, beside the hits. English words. */
  pictures?: boolean
  pictureLimit?: number
  /** An open picture embedder, for tests and callers that keep one; opened and closed here when absent. */
  pictureEmbedder?: PictureEmbedder
  /** The period the words name, `[from, to)` ms: without a `date:`, a long note's excerpt shows its lines dated in it. */
  period?: { from: number; to: number; named?: string[] }
}

/** Where in the note's indexed text (title, then text) its best chunk by meaning stands. */
type Passage = { start: number; end: number }

type Held = {
  note: Note
  at: string
  score: number
  foundBy: ("title" | "words" | "meaning")[]
  passage?: Passage
}

const MAX_NOTES_OFFSET = 1000
/** How deep each half is read before the two are merged. */
const CANDIDATES = 50

/** The documents nearest to what the words describe by their picture. A missing model is a note, not a failure. */
const pictureLane = async (
  store: MessageStore,
  query: string,
  {
    folderIds,
    source,
    limit,
    env,
    command,
    embedder,
  }: {
    folderIds: string[] | undefined
    source: Note["source"] | undefined
    limit: number
    env: NodeJS.ProcessEnv | undefined
    command: string | undefined
    embedder: PictureEmbedder | undefined
  },
): Promise<Pick<NotesFound, "pictures" | "pictures_skipped">> => {
  const words = plainWords(query)
  if (words === "" || source === "internal") return {}
  let vector: Float32Array
  try {
    const use =
      embedder ??
      (await openPictureEmbedderFor({
        ...(env === undefined ? {} : { env }),
        ...(command === undefined ? {} : { command }),
      }))
    try {
      vector = await use.embedQuery(words)
    } finally {
      if (!embedder) await use.close()
    }
  } catch (error) {
    if (error instanceof CliError && error.code === "not_found") return { pictures_skipped: error.message }
    throw error
  }
  const near = await store.notes.nearestPictures(imageModel(DEFAULT_IMAGE_MODEL).key, vector, {
    limit,
    ...(folderIds === undefined ? {} : { folderIds }),
  })
  return {
    pictures: near
      .filter(({ score }) => score >= PICTURE_FLOOR)
      .map(({ ref, score }) => ({ ref, score: Number(score.toFixed(4)) })),
  }
}

/**
 * A `source:` every hit must match, and the query without it. The meaning half and the picture lane cannot read a
 * field, so they get the source and the rest of the words; the words half still compiles the field itself.
 */
export const noteSourceOfQuery = (query: string): { source?: Note["source"]; rest: string } => {
  let root: QueryNode
  try {
    root = parseLucene(query, { ...SEARCH_QUERY, defaultField: "text" }).root
  } catch {
    return { rest: query }
  }
  const required =
    root.kind === "predicate"
      ? [root]
      : root.clauses.flatMap(({ occur, node }) => (occur === "must" && node.kind === "predicate" ? [node] : []))
  const typed = required.find(
    ({ field, operator }) => field === "source" && (operator === "term" || operator === "phrase"),
  )
  const source = typed?.value.toLowerCase()
  if (typed === undefined || (source !== "internal" && source !== "file")) return { rest: query }
  const rest = `${query.slice(0, typed.span.start).replace(/\s*(?:AND|&&)\s*$/u, "")} ${query
    .slice(typed.span.end)
    .replace(/^\s*(?:AND|&&)\s*/u, "")}`.trim()
  try {
    if (rest) parseLucene(rest, { ...SEARCH_QUERY, defaultField: "text" })
  } catch {
    return { source, rest: query }
  }
  return { source, rest }
}

/** `in:notes` holds for every note and document. */
const EVERY_NOTE = { kind: "predicate", field: "in", operator: "term", value: "notes" } as const

export const fieldsOfQuery = (root: QueryNode): QueryNode | undefined => fieldsOf(root, EVERY_NOTE)

const allOf = (nodes: QueryNode[]): QueryNode | undefined =>
  nodes.length <= 1
    ? nodes[0]
    : {
        kind: "boolean",
        clauses: nodes.map((node) => ({ occur: "must" as const, node })),
        span: { start: 0, end: 0 },
      }

/**
 * The notes of `refs` that match `root`, in the order of `refs`, each with the time `date:` read. One store query over
 * just those notes, so a filter that matches thousands of notes still checks every candidate.
 */
const matching = async (
  store: MessageStore,
  refs: string[],
  root: QueryNode | undefined,
  scope: Pick<NotesSearchRequest, "folderIds" | "withInternal" | "source" | "timezone">,
): Promise<Map<string, { note: Note; at: string }>> => {
  if (refs.length === 0) return new Map()
  const resolved = await resolvedQuery(store, root ?? { ...EVERY_NOTE, span: { start: 0, end: 0 } }, scope.timezone)
  const found = await store.notes.search({
    root: resolved.root,
    refs,
    limit: refs.length,
    ...(scope.folderIds ? { folderIds: scope.folderIds } : {}),
    ...(scope.withInternal ? { withInternal: true } : {}),
    ...(scope.source ? { source: scope.source } : {}),
    ...(resolved.stemmer ? { stemmer: resolved.stemmer } : {}),
  })
  return new Map(found.items.map(({ ref, note, at }) => [ref, { note, at }]))
}

/**
 * The most notes a filter may hold for meaning to rank all of them, each by its best chunk. Above it, meaning ranks
 * the nearest notes overall and keeps those inside the filter, so a narrow filter over a large store loses some. On
 * the owner's store (1,454 documents, 23,308 chunks) scoring all of them took ~0.5 s against ~0.17 s for the
 * nearest 50 overall, and the cost grows with chunks, so 2,000 notes keeps it under a second at that density.
 */
export const RANK_WITHIN = 2000

/** The notes of a filter, newest first, when there are at most `RANK_WITHIN`; `undefined` when more, or too costly. */
const filterRefs = async (
  store: MessageStore,
  narrowing: QueryNode,
  scope: Pick<NotesSearchRequest, "folderIds" | "withInternal" | "source" | "timezone">,
): Promise<string[] | undefined> => {
  const resolved = await resolvedQuery(store, narrowing, scope.timezone)
  try {
    const found = await store.notes.matchingRefs({
      root: resolved.root,
      limit: RANK_WITHIN,
      ...(scope.folderIds ? { folderIds: scope.folderIds } : {}),
      ...(scope.withInternal ? { withInternal: true } : {}),
      ...(scope.source ? { source: scope.source } : {}),
      ...(resolved.stemmer ? { stemmer: resolved.stemmer } : {}),
    })
    return found.hasMore ? undefined : found.refs
  } catch (error) {
    if (isQueryLimit(error)) return undefined
    throw error
  }
}

/**
 * The notes the words find, with those found by meaning: every note the search would list, paged to the end. Never
 * below what the page already showed; a count the store refuses as too costly is that lower bound.
 */
const notesTotal = async (
  store: MessageStore,
  text: string,
  {
    exact,
    scope,
    shown,
    hasMore,
  }: {
    exact: boolean
    scope: Pick<NotesSearchRequest, "folderIds" | "withInternal" | "source" | "timezone">
    shown: number
    hasMore: boolean
  },
  others: string[],
  othersComplete: boolean,
): Promise<SearchTotal> => {
  let words: { refs: string[]; hasMore: boolean }
  try {
    const { root, stemmer } = await storeQuery(store, text, {
      exact,
      ...(scope.timezone ? { timezone: scope.timezone } : {}),
    })
    words = await store.notes.matchingRefs({
      root,
      limit: TOTAL_CAP,
      ...(scope.folderIds ? { folderIds: scope.folderIds } : {}),
      ...(scope.withInternal ? { withInternal: true } : {}),
      ...(scope.source ? { source: scope.source } : {}),
      ...(stemmer ? { stemmer } : {}),
    })
  } catch (error) {
    if (isQueryLimit(error)) return totalOf(undefined, shown, hasMore)
    throw error
  }
  const count = new Set([...words.refs, ...others]).size + (words.hasMore ? 1 : 0)
  return totalOf(count, shown, hasMore, othersComplete)
}

/**
 * `search notes`: words and stems, and meaning when the local model is there, merged by reciprocal rank;
 * each hit says which half found it, and the answer lists what the notes found link to. Every field of the query and
 * of `filter` holds for every hit, found by words or by meaning; a query of fields alone is not searched by meaning.
 */
export const searchNotes = async (
  store: MessageStore,
  query: string,
  {
    limit = 20,
    offset = 0,
    tag,
    filter: expression,
    folderIds,
    withInternal,
    source: given,
    exact = false,
    quick = false,
    discover = true,
    timezone,
    timeLimitMs,
    env,
    command,
    embedders,
    pictures: withPictures = false,
    pictureLimit = 5,
    pictureEmbedder,
    period,
  }: NotesQuery = {},
): Promise<NotesFound> => {
  query = plainQuery(query)
  const typed = noteSourceOfQuery(query)
  const source = given ?? typed.source
  const rest = typed.source !== undefined && typed.source === source ? typed.rest : query
  const label = tag === undefined ? undefined : normalizeTag(tag)
  const filter =
    [expression ? `(${expression})` : "", label === undefined ? "" : `tag:${label}`].filter(Boolean).join(" AND ") ||
    undefined
  const lookup = discover && !exact && !quick ? questionLookup(query) : undefined
  const parsed = query.trim() ? parsedQuery(lookup === undefined ? query : questionText(query), exact) : undefined
  const words = parsed === undefined ? "" : meaningWords(parsed)
  const narrowing = allOf([
    ...(parsed === undefined ? [] : [fieldsOfQuery(parsed)].filter((node) => node !== undefined)),
    ...(filter === undefined ? [] : [parsedQuery(filter)]),
  ])
  const asked = lookup ?? query
  const text = [asked.trim() ? `(${asked})` : "", filter ?? ""].filter(Boolean).join(" AND ")
  const window = offset + limit
  const scope = {
    ...(folderIds === undefined ? {} : { folderIds }),
    ...(withInternal ? { withInternal: true } : {}),
    ...(source === undefined ? {} : { source }),
    ...(timezone === undefined ? {} : { timezone }),
  }
  let meaningSkipped: string | undefined
  let meaning: { ref: string; note: Note; at: string; range?: Passage }[] | undefined
  const cosines = new Map<string, number>()
  /** Every note found by meaning; `meaningComplete` is false when the nearest overall were cut at the depth. */
  let meaningRefs: Set<string> | undefined
  let meaningComplete = true
  if (exact) meaningSkipped = "--exact searches words as written"
  else if (words) {
    const lane = {
      command,
      ...(env === undefined ? {} : { env }),
      ...(embedders === undefined ? {} : { embedders }),
      ...(folderIds === undefined ? {} : { folderIds }),
      ...(withInternal ? { withInternal: true } : {}),
      ...(source === undefined ? {} : { source }),
    }
    const depth = Math.max(window, CANDIDATES)
    try {
      const within = narrowing === undefined ? undefined : await filterRefs(store, narrowing, scope)
      let nearest: { ref: string; score: number; range?: Passage }[]
      if (within === undefined) {
        nearest = await nearestNotes(store, words, { ...lane, limit: depth })
        meaningComplete = nearest.length < depth
      } else {
        const ranked = within.length ? await nearestAmong(store, words, within, { ...lane, limit: depth }) : []
        meaningComplete = ranked.length !== depth
        meaningRefs = new Set(ranked.map(({ ref }) => ref))
        nearest = ranked.slice(0, depth)
      }
      const allowed = await matching(
        store,
        nearest.map(({ ref }) => ref),
        narrowing,
        scope,
      )
      meaning = nearest.flatMap(({ ref, score, range }) => {
        const found = allowed.get(ref)
        if (found) cosines.set(ref, score)
        return found ? [{ ref, ...found, ...(range ? { range } : {}) }] : []
      })
      meaningRefs ??= new Set(meaning.map(({ ref }) => ref))
    } catch (error) {
      if (!(error instanceof CliError && error.code === "not_found")) throw error
      meaningSkipped = error.message
    }
  }
  const titleWords = plainQueryWords(rest)
  const titleText = plainQueryText(rest)
  const titled =
    titleText === undefined
      ? { hits: [], capped: false }
      : await titleLane(store, titleText, { source, exact }, (refs) =>
          matching(store, refs, filter === undefined ? undefined : parsedQuery(filter), scope),
        )
  const slice = meaning === undefined && titled.hits.length === 0
  const matched = await searchNotesQuery(store, {
    text,
    limit: slice ? limit : Math.max(window, CANDIDATES) + titled.hits.length,
    offset: slice ? offset : 0,
    exact,
    ...(quick ? { quick } : {}),
    ...(timeLimitMs === undefined ? {} : { timeLimitMs }),
    ...scope,
  })
  const ranked = new Map<string, Held>()
  const add = (list: { ref: string; note: Note; at: string; range?: Passage }[], by: "words" | "meaning") =>
    list.forEach(({ ref, note, at, range }, rank) => {
      const held: Held = ranked.get(ref) ?? { note, at, score: 0, foundBy: [] }
      held.foundBy.push(by)
      if (range) held.passage = range
      ranked.set(ref, held)
      const vote = 1 / (RRF_K + rank + 1)
      // A question's any-word list holds nearly every note meaning finds; a second vote there buried notes found by
      // words alone (recall@10 0.55 against 1.00, cli-testing knowledge-graph-memory, MEMO-36).
      if (by === "meaning" && lookup !== undefined && held.foundBy.includes("words"))
        held.score = Math.max(held.score, vote)
      else held.score += vote
    })
  add(matched.items, "words")
  if (meaning !== undefined) add(meaning, "meaning")
  const merged = withTitleHits(
    [...ranked.entries()].sort(([, a], [, b]) => b.score - a.score),
    titled.hits.map(({ ref, tier, note, at }) => ({ ref, tier, held: { note, at, score: 0, foundBy: ["title"] } })),
  )
  const ordered = titleWords === undefined ? merged : equalTitleFirst(merged, titleWords)
  const page = slice ? ordered : ordered.slice(offset, window)
  const hasMore = slice ? matched.hasMore : ordered.length > window || matched.hasMore || titled.capped
  const total = await notesTotal(
    store,
    text,
    { exact, scope, shown: offset + page.length, hasMore },
    [...titled.hits.map(({ ref }) => ref), ...(meaningRefs ?? [])],
    meaningComplete,
  )
  const days = excerptWindow(narrowing, timezoneOf(timezone), period)
  const hits: FoundNote[] = []
  const counts = new Map<string, LinkedRecord>()
  const accounts = await store.accounts.storedAccounts()
  const profiles = await store.accounts.profiles()
  for (const [ref, { note, at, foundBy, passage }] of page) {
    const links = (await store.notes.links({ from: ref })).map(({ to, targetText, kind, anchor }) => ({
      to,
      target_text: targetText,
      kind,
      anchor,
    }))
    const dated = days ? datedLinesOf(note.text, days).inside.length : 0
    hits.push({
      ref,
      source: note.source,
      folder_id: note.folderId,
      path: note.path,
      title: note.title,
      ...documentSource(
        note,
        accounts,
        profiles,
        note.source === "file" ? (await store.files.ofDocument(note.ref))[0] : undefined,
      ),
      updated_at: at,
      ...noteAuthor(note),
      excerpt:
        (days && datedExcerpt(note.text, days, words, days.named && { periodWords: days.named })) ??
        (passage
          ? notePassage(note, passage, words, { byWords: foundBy.includes("words") })
          : noteExcerpt(note.text, words)),
      ...(shownWhole(note.text) ? {} : { text_length: Array.from(note.text).length }),
      ...(dated ? { dated_inside: dated } : {}),
      links,
      found_by: foundBy,
      ...(cosines.has(ref) ? { meaning_score: cosines.get(ref) as number } : {}),
    })
    for (const link of new Map(links.map((link) => [link.to ?? `?${link.target_text}`, link])).values()) {
      const key = link.to ?? `?${link.target_text}`
      const known = counts.get(key) ?? { ref: link.to, name: link.target_text, notes: 0 }
      known.notes++
      counts.set(key, known)
    }
  }
  const names = new Map<string, string>(
    [...(await store.knowledge.organizations()), ...(await store.knowledge.projects())].map(({ ref, name }) => [
      ref,
      name,
    ]),
  )
  for (const record of counts.values()) {
    if (record.ref && names.has(record.ref)) record.name = names.get(record.ref) ?? record.name
    if (record.ref?.startsWith("person:"))
      record.name = (await store.people.personByUid(record.ref.slice("person:".length)))?.name ?? record.name
    if (record.ref?.startsWith("note:") || record.ref?.startsWith("document:"))
      record.name = (await store.notes.note(record.ref).catch(() => undefined))?.title ?? record.name
  }
  const lane = withPictures
    ? await pictureLane(store, words, {
        folderIds,
        source,
        limit: pictureLimit,
        env,
        command,
        embedder: pictureEmbedder,
      })
    : {}
  if (lane.pictures && narrowing !== undefined) {
    const allowed = await matching(
      store,
      lane.pictures.map(({ ref }) => ref),
      narrowing,
      scope,
    )
    lane.pictures = lane.pictures.filter(({ ref }) => allowed.has(ref))
  }
  return {
    query,
    ...(label === undefined ? {} : { tag: label }),
    ...(filter === undefined ? {} : { filter }),
    by: meaning === undefined ? "words" : "words and meaning",
    ...(meaningSkipped === undefined ? {} : { meaning_skipped: meaningSkipped }),
    items: hits,
    total,
    hasMore: hasMore,
    ...(hasMore && window <= MAX_NOTES_OFFSET ? { nextOffset: window } : {}),
    linked: [...counts.values()].sort(
      (a, b) => b.notes - a.notes || (a.name ?? a.ref ?? "").localeCompare(b.name ?? b.ref ?? ""),
    ),
    ...lane,
  }
}

/**
 * What `notes:internal`, `notes:<folder id>` and an import's own account (`phone:office-pbx`) ask of the store: one
 * query, so a page of it is one page. `stored` gives an import's account its store id.
 */
export const notesScopeOf = (
  accounts: readonly AccountKey[],
  stored: readonly StoredAccount[] = [],
): Pick<NotesQuery, "folderIds" | "withInternal" | "source"> => {
  const folderIds = accounts
    .filter(({ provider, account }) => provider !== "notes" || account !== INTERNAL_NOTES)
    .map(({ provider, account }) =>
      provider === "notes"
        ? account
        : String(stored.find((one) => one.provider === provider && one.account === account)?.id ?? 0),
    )
  if (!folderIds.length) return { source: "internal" }
  return { folderIds, ...(accounts.length > folderIds.length ? { withInternal: true } : {}) }
}

/** The accounts of import-only providers: their documents stay under their own key, `phone:office-pbx`. */
export const importAccounts = async (store: MessageStore): Promise<StoredAccount[]> =>
  (await store.accounts.storedAccounts()).filter(({ provider }) => isImportedProvider(provider))

export interface NotesFoundOf extends NotesFound {
  /** Every notes account read: `internal`, each folder's id, and each import's account by its own key. */
  accounts: { resource: "notes"; provider: string; account: string }[]
  /** A `--source` entry naming nothing `search notes` reads. */
  skipped: SkippedSource[]
}

/**
 * `search notes` with `--source`: the notes accounts the list names — `notes:internal`, `notes:<folder id>`, `notes`
 * — and every entry naming none of them in `skipped`. Without a list, every notes account `type` leaves in.
 */
export const searchNotesOf = async (
  store: MessageStore,
  account: AccountKey,
  text: string,
  {
    accounts: list,
    app,
    env,
    ...query
  }: Omit<NotesQuery, "folderIds" | "withInternal"> & { accounts?: string; app?: AppIdentity; env?: NodeJS.ProcessEnv },
): Promise<NotesFoundOf> => {
  text = plainQuery(text)
  const own = app?.command ?? query.command
  const what = `${own === undefined ? "" : `${own} `}search notes`
  const held = [
    { provider: "notes", account: INTERNAL_NOTES },
    ...(await store.notes.folders()).map(({ id }) => ({ provider: "notes", account: id })),
    ...(await store.notes.documentsAccounts()).map(({ id }) => ({ provider: "notes", account: id })),
    ...[await store.notes.addedAccount()].flatMap((added) => (added ? [{ provider: "notes", account: added.id }] : [])),
    ...(await importAccounts(store)).map(({ provider, account }) => ({ provider, account })),
  ]
  const lock = groupLockOf(app, env)
  const typedScope = list ?? (lock === undefined ? undefined : `group:${lock}`)
  // memo's own notes are the owner's, so a group reads them beside its folders (WC-ACCT-13).
  const notesScope =
    typedScope !== undefined && /(^|,)\s*group:/i.test(typedScope)
      ? `${typedScope},${sourceOf(OWNER_NOTES)}`
      : typedScope
  const named =
    notesScope === undefined
      ? { accounts: held, skipped: [] }
      : fitting(
          entriesOfList(notesScope, await listContextOf(store, account, app, undefined, env)),
          ["notes", "documents"],
          what,
        )
  const source = query.source ?? noteSourceOfQuery(text).source
  const internal = ({ provider, account }: AccountKey) => provider === "notes" && account === INTERNAL_NOTES
  const typed = named.accounts.filter((one) => source === undefined || internal(one) === (source === "internal"))
  if (!typed.length && list !== undefined)
    throw new CliError(
      "validation_error",
      source === "internal"
        ? "the query's source:internal keeps the notes written in wcat, and the --source list names none of them: " +
            "add notes:internal to --source, or drop source:internal from the query"
        : "the query's source:file keeps the files from notes folders, and the --source list names none of them: " +
            "add notes:<folder id> to --source, or drop source:file from the query",
    )
  const scope = list === undefined ? {} : notesScopeOf(typed, await store.accounts.storedAccounts())
  const found = await searchNotes(store, text, {
    ...query,
    ...scope,
    ...(source ? { source } : {}),
    ...(env === undefined ? {} : { env }),
  })
  return {
    ...found,
    accounts: typed.map(({ provider, account }) => ({ resource: "notes", provider, account })),
    skipped: named.skipped,
  }
}
