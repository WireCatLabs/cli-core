import { CliError } from "@wirecat/cli-base"
import { calendarKey } from "../domain/calendar.js"
import { parseLocator } from "../domain/locator.js"
import type { Page } from "../domain/models.js"
import { isImportedProvider, kindIn, UNKNOWN_PROVIDER } from "../domain/providers.js"
import { type MessengerTraits, syncsOneChat } from "../ports/traits.js"
import type { SkippedSource } from "../search/account-list.js"
import { PRESET_VERSION } from "../search/lucene/presets.js"
import { FIELD_VERSION, isPresence, validateAst, validateFields } from "../search/lucene/registry.js"
import {
  hasStems,
  hasText,
  isStemmed,
  type QueryExecution,
  type ResolvedNode,
  type ResolvedPredicate,
} from "../search/lucene/resolved.js"
import { inSource, sourceOf } from "../search/query.js"
import { createStemmer, cutsDeep, DEFAULT_STEMMERS, type Stemmer } from "../search/stem.js"
import { normalize } from "../store/normalize.js"
import type { ScoredHit, StemsState } from "../store/store.js"
import {
  type AccountKey,
  CHAT_LIST_KEY,
  type ChatCompleteness,
  type ChatStats,
  type MessageStore,
} from "../store/store.js"
import { withExcerpt } from "./excerpt.js"
import { mailAround, mergeMail, withMailThreads } from "./mail-search.js"
import { chatAmong, chatsMatchingIn, senderAmong, sendersMatching } from "./message-resolution.js"
import type { SearchFound, SearchQuery } from "./messages.js"
import { plainQueryText } from "./notes-title-tier.js"
import { accountsOfKind, listedAccounts, MAIL } from "./search-kind.js"

const PERSON_FIELDS = new Set(["from", "to", "cc", "bcc"])
const MAIL_FIELDS = new Set(["to", "cc", "bcc", "subject", "mailbox", "label", "is", "list", "type", "reach"])

import {
  type Predicate,
  parseLucene,
  type QueryAst,
  type QueryNode,
  timezoneOf,
  walkQuery,
} from "@wirecat/cli-base/query"
import { MESSAGE_PARSING, searchError } from "../search/lucene/types.js"
import { datesNamed } from "../search/question-period.js"
import { rangeOf } from "../search/service-query.js"
import type { SearchRefreshed } from "./search-refresh.js"

export interface QueryMetadata {
  language: "lucene-v1"
  discovery?: {
    /** `lexical-strict` when the query's own syntax (-, OR, NOT, groups…) chose the word hits, not a relaxed OR. */
    method: "lexical-partial" | "lexical-strict"
    candidateDepth: number
    candidates: number
    repliesAdded: number
    /** Later messages shown with the first hits because they share a rare word with one. */
    followUps: number
    truncated: boolean
    terms: string[]
    queries: string[]
    /** Present when meaning was searched too: the model, and how many of its nearest messages the filters allowed. */
    meaning?: { model: string; candidates: number }
    /** Present when the reranker reordered the first hits: the model, and how many it read. */
    rerank?: { model: string; scored: number }
  }
  version: 1
  fieldsVersion: number
  presetVersion: number
  timezone: string
  order: "newest" | "relevance"
  /** Present when a `text` term or phrase was stemmed: which stemmer, and each word's stem. */
  stemming?: QueryStemming
}
export type QueryStemming =
  | { applied: true; analyzer: string; terms: { word: string; stem: string; stemmer: string }[] }
  /**
   * The stems were not ready, so words matched their own forms only: `building` until the fill ends
   * (`store migrate` finishes it now), `stemmer_unknown` when a newer tool chose stemmers this one lacks.
   */
  | { applied: false; reason: "building" | "stemmer_unknown"; done: number; total: number; pending: number }
export interface SearchCoverage {
  state: "complete" | "partial" | "unknown" | "stale"
  /** The oldest `messages sync` of the chats in scope; `null` when one of them was never fetched. */
  lastSyncedAt: string | null
  /** Every account in scope has handed the store its whole chat list at least once. */
  inventoryComplete: boolean
  accounts: AccountKey[]
  chat?: string
  coveredChats: number
  /** Stored messages in the chats searched. */
  messages: number
  /** The chats searched, by what the store holds of them; `behind` misses messages newer than it holds. */
  chats: { complete: number; partial: number; neverFetched: number; behind: number; withGaps: number }
  /** Up to ten chats a fetch would improve, most recently active first. */
  attention: {
    chatId: string
    title: string | null
    state: ChatCompleteness["state"]
    gaps: boolean
    behind: boolean
  }[]
  /** The one command that would most improve this answer; `null` when the archive holds what it can. */
  next: string | null
}
const positiveSources = (node: QueryNode): string[] =>
  node.kind === "predicate"
    ? node.field === "in"
      ? [node.value.toLowerCase()]
      : []
    : node.clauses.filter(({ occur }) => occur !== "must_not").flatMap(({ node }) => positiveSources(node))
export interface Prepared {
  wordsReady: boolean
  stemsReady: boolean
  stemming?: QueryStemming
  execution: QueryExecution
  timezone: string
  scopeAccounts: AccountKey[]
  skipped?: SkippedSource[]
  selectedChat?: { account: AccountKey; chatId: string }
}
/**
 * What every step of one search would read again — the index state, the stemmers, each chat it names — read once for
 * the whole search. Only within one search: between searches upkeep moves the index on.
 */
export type SearchReads = Map<string, Promise<unknown>>

const readOnce = <T>(reads: SearchReads | undefined, key: string, read: () => Promise<T>): Promise<T> => {
  if (!reads) return read()
  const held = (reads.get(key) as Promise<T> | undefined) ?? read()
  reads.set(key, held)
  return held
}

export const prepareLucene = async (
  store: MessageStore,
  account: AccountKey,
  request: SearchQuery,
  messenger: Partial<Pick<MessengerTraits, "savedChatId" | "app">> & {
    messageStars?: boolean
    /** The run's environment, where a group lock is read (WC-ACCT-13). */
    env?: NodeJS.ProcessEnv
  },
): Promise<Prepared> => {
  if (!Number.isInteger(request.limit) || request.limit < 1 || request.limit > QUERY_PAGE_LIMIT)
    searchError("query.invalid-limit", { start: 0, end: 0 }, `use 1–${QUERY_PAGE_LIMIT} results`)
  if (
    request.context !== undefined &&
    (!Number.isInteger(request.context) || request.context < 0 || request.context > 20)
  )
    searchError("query.invalid-context", { start: 0, end: 0 }, "use 0–20 surrounding messages")
  if (request.ast !== undefined && request.text !== undefined)
    searchError("query.conflict", { start: 0, end: 0 }, "give text or AST, not both")
  if (request.ast !== undefined && request.exact)
    searchError("query.conflict", { start: 0, end: 0 }, "an AST names its fields — use field exact instead of exact")
  const ast: QueryAst =
    request.ast !== undefined
      ? validateAst(request.ast, { presence: true })
      : request.text === undefined
        ? {
            version: 1,
            language: "lucene-v1",
            root: {
              kind: "predicate",
              field: "date",
              operator: "range",
              value: "*",
              upper: "*",
              lower_inclusive: true,
              upper_inclusive: true,
              span: { start: 0, end: 0 },
            },
          }
        : validateFields(
            parseLucene(request.text, { ...MESSAGE_PARSING, defaultField: request.exact ? "exact" : "text" }),
            { presence: true },
          )
  const timezone = timezoneOf(request.timezone)
  const stored = await store.accounts.accounts()
  // A fresh store has no row yet for the account it runs as; "every account" still means that one.
  const held = stored.some((one) => one.provider === account.provider && one.account === account.account)
    ? stored
    : [account, ...stored]
  const providers = [...new Set([account.provider, ...held.map(({ provider }) => provider)])]
  const leaves = walkQuery(ast.root)
  const sources = positiveSources(ast.root).map((value) => sourceOf("in:", value, providers))
  for (const leaf of leaves.filter(({ field }) => field === "in")) sourceOf("in:", leaf.value, providers)
  const listed = await listedAccounts(store, account, request.source, messenger.app, request.kind, messenger.env)
  const source = request.source === undefined || listed ? undefined : sourceOf("--source", request.source, providers)
  if (request.accounts !== undefined && (request.source !== undefined || sources.length > 0))
    throw new CliError("validation_error", "this search reads the accounts it was given — not with in: or --source")
  if (listed && sources.length > 0)
    throw new CliError("validation_error", "--source names the accounts — leave in: out, or put it in the list")
  if (request.accounts?.length === 0) throw new CliError("validation_error", "a search names at least one account")
  if (request.senders !== undefined && leaves.some(({ field }) => field === "from"))
    throw new CliError("validation_error", "--from and from: together — name the people once")
  const chosen =
    request.accounts ??
    listed?.accounts ??
    (source !== undefined
      ? held.filter(({ provider }) => inSource(source, provider))
      : sources.length
        ? held.filter(({ provider }) => sources.some((source) => inSource(source, provider)))
        : [account])
  // The account running is the app's own: its provider is a messenger whether or not an entry names it.
  const unknown = chosen.filter(({ provider }) => provider !== account.provider && kindIn(provider) === undefined)
  const unknownSkipped: SkippedSource[] = unknown.map(({ provider, account }) => ({
    source: `${provider}:${account}`,
    code: "not_found",
    reason: UNKNOWN_PROVIDER,
  }))
  if (unknown.length > 0 && unknown.length === chosen.length)
    throw new CliError(
      "not_found",
      `this search reads nothing: ${unknownSkipped.map(({ source }) => source).join(", ")} (${UNKNOWN_PROVIDER})`,
    )
  const skipped = [...(listed?.skipped ?? []), ...unknownSkipped]
  const accounts = accountsOfKind(
    request.kind,
    chosen.filter((one) => !unknown.includes(one)),
    held,
    source ?? (sources.includes("email") ? "email" : sources[0]),
    messenger.app?.command,
    request.mailAccount,
    listed !== undefined || request.accounts !== undefined,
  )
  const scopeAccounts = accounts.map(({ provider, account }) => ({ provider, account }))
  const chatLookup = scopeAccounts.some(({ provider }) => provider === MAIL) ? withMailThreads(store) : store
  const mailField = leaves.find(
    ({ field, value }) =>
      MAIL_FIELDS.has(field) &&
      !(field === "is" && value.toLowerCase() === "starred" && messenger.messageStars === true),
  )
  if (mailField && !scopeAccounts.some(({ provider }) => provider === MAIL))
    searchError(
      "query.unsupported-field",
      mailField.span,
      `${mailField.field}: is a mail field — wcat search mail reads it`,
    )
  const chatIn = (reference: string) =>
    readOnce(request.reads, `chat:${JSON.stringify(scopeAccounts)}:${reference}`, () =>
      chatAmong(messenger, chatLookup, scopeAccounts, reference),
    )
  const globalChat = request.chat === undefined ? undefined : await chatIn(request.chat)
  const resolve = async (node: QueryNode): Promise<ResolvedNode> => {
    if (node.kind === "boolean")
      return {
        ...node,
        clauses: await Promise.all(node.clauses.map(async ({ occur, node }) => ({ occur, node: await resolve(node) }))),
      }
    if (isPresence(node)) return node
    if (node.field === "chat" && node.operator === "wildcard")
      return anyOf(node, await chatsMatchingIn(chatLookup, scopeAccounts, node.value), (chat) => ({ chat }))
    if (node.field === "chat") return { ...node, resolution: { chat: await chatIn(node.value) } }
    const person = PERSON_FIELDS.has(node.field) && !(node.field === "from" && node.value.toLowerCase() === "me")
    if (person && node.operator === "wildcard")
      return anyOf(node, await sendersMatching(store, scopeAccounts, node.field, node.value), (sender) => ({ sender }))
    if (person)
      return { ...node, resolution: { sender: await senderAmong(store, scopeAccounts, node.value, node.field) } }
    if (node.field === "from") return { ...node, resolution: { outgoing: true } }
    if (node.field === "date")
      return {
        ...node,
        resolution: { date: rangeOf(node, timezone) },
      }
    return node
  }
  const root = await resolve(ast.root)
  const chats = leaves.filter(({ field }) => field === "chat")
  const [lone] = chats.length === 1 && chats[0] && requiresChat(ast.root, chats[0]) ? chats : []
  const loneChats =
    lone === undefined || globalChat
      ? []
      : lone.operator === "wildcard"
        ? await chatsMatchingIn(chatLookup, scopeAccounts, lone.value)
        : [await chatIn(lone.value)]
  const selectedChat = globalChat ?? (loneChats.length === 1 ? loneChats[0] : undefined)
  if (leaves.some(({ field }) => field === "topic") && !selectedChat)
    searchError("query.topic-scope", { start: 0, end: 0 }, "name one chat with chat:, required")
  const wordsReady =
    (await readOnce(request.reads, "words", () => store.searchIndex.searchIndexState()))?.ready === true
  if (hasText(ast.root) && !wordsReady) await indexNotReady(store, messenger.app?.command)
  const stems = await readOnce(request.reads, "stems", () => store.searchIndex.stemsState())
  const stemsReady = stems?.ready === true
  const { stemmer, unstemmed } = hasStems(ast.root)
    ? await searchStemming(store, messenger.app?.command, root, request.reads)
    : {}
  const placed = request.quick ? root : await withContext(store, root, stemmer, timezone)
  const execution: QueryExecution = {
    root: placed,
    accounts: scopeAccounts,
    limit: request.limit,
    ...(request.senders === undefined ? {} : { senders: request.senders }),
    ...(selectedChat ? { chat: selectedChat } : {}),
    ...(request.signal ? { signal: request.signal } : {}),
    ...(request.timeLimitMs === undefined ? {} : { timeLimitMs: request.timeLimitMs }),
    ...(request.spentMs === undefined ? {} : { spentMs: request.spentMs }),
    newest: request.newest,
    ...(request.newestRows === undefined ? {} : { newestRows: request.newestRows }),
    ...(request.stemsOnly ? { stemsOnly: true } : {}),
    ...(stemmer ? { stemmer } : {}),
    ...(unstemmed ? { unstemmed: true } : {}),
    ...(request.only ? { only: request.only } : {}),
  }
  return {
    execution,
    timezone,
    wordsReady,
    stemsReady,
    ...(stemmer ? { stemming: stemmingOf(ast.root, stemmer) } : unstemmed ? { stemming: unstemmed } : {}),
    scopeAccounts,
    ...(skipped.length ? { skipped } : {}),
    ...(selectedChat ? { selectedChat } : {}),
  }
}
/**
 * The stemmer a search with stemmed words runs with. While the stems are built, or chosen by a newer
 * tool, none: a half-built stem index would silently drop matches, while the word index answers each
 * word's own form. Stems waiting for the owner's `store rebuild` still refuse.
 */
export const searchStemming = async (
  store: MessageStore,
  command?: string,
  root?: QueryNode,
  reads?: SearchReads,
): Promise<{ stemmer?: Stemmer; unstemmed?: QueryStemming }> => {
  const stems = await readOnce(reads, "stems", () => store.searchIndex.stemsState())
  // Ready means the setting is one this build knows, so `null` cannot reach here.
  if (stems?.ready) {
    const choices = (await readOnce(reads, "stemmers", () => store.searchIndex.stemmers())) ?? DEFAULT_STEMMERS
    const stemmer = createStemmer(choices)
    const deep = root
      ? walkQuery(root)
          .filter(isStemmed)
          .flatMap(({ value }) => normalize(value).match(/[\p{L}\p{N}]+/gu) ?? [])
          .filter((word) => cutsDeep(stemmer, word))
      : []
    if (!deep.length) return { stemmer }
    return { stemmer: createStemmer(choices, { whole: await store.searchIndex.heldStems(deep) }) }
  }
  if (stems?.cause !== "building" && stems?.cause !== "stemmer_unknown") return stemsNotReady(stems, command)
  return {
    unstemmed: {
      applied: false,
      reason: stems.cause,
      done: Math.min(stems.filledThrough, stems.watermark),
      total: stems.watermark,
      pending: stems.pending,
    },
  }
}
/**
 * Each bare word of a query of two or more with where it may be found besides a message's text: the chats whose title
 * and the people whose name hold it, and the local dates it names. The compiler takes them only for a message whose
 * own text holds another of the words, so the text still decides what is found.
 */
const withContext = async (
  store: MessageStore,
  root: ResolvedNode,
  stemmer: Stemmer | undefined,
  zone: string,
): Promise<ResolvedNode> => {
  const bare = walkQuery(root as QueryNode).filter(
    (leaf) => leaf.kind === "predicate" && leaf.implicit === true && leaf.operator === "term" && isStemmed(leaf),
  ) as ResolvedPredicate[]
  if (bare.length < 2) return root
  const holders = await store.searchIndex.wordHolders(
    bare.map(({ value }) => value),
    stemmer ? (token) => stemmer.stemToken(token) : undefined,
  )
  const now = Date.now()
  const contexts = new Map(
    bare.flatMap((leaf, at) => {
      const { chats = [], senders = [] } = holders[at] ?? {}
      const dates = datesNamed(leaf.value, now, zone)
      return chats.length || senders.length || dates.length ? [[leaf, { chats, senders, dates }] as const] : []
    }),
  )
  if (!contexts.size) return root
  const place = (node: ResolvedNode): ResolvedNode => {
    if (node.kind === "boolean")
      return { ...node, clauses: node.clauses.map((one) => ({ ...one, node: place(one.node) })) }
    const context = contexts.get(node)
    return context ? { ...node, resolution: { ...node.resolution, context } } : node
  }
  return place(root)
}

/** Sets the stemming `searchStemming` chose on an execution built without `prepareLucene`. */
export const stemExecution = async (execution: QueryExecution, store: MessageStore): Promise<void> => {
  if (!hasStems(execution.root)) return
  const { stemmer, unstemmed } = await searchStemming(store, undefined, execution.root)
  if (stemmer) execution.stemmer = stemmer
  if (unstemmed) execution.unstemmed = true
}
const stemmingOf = (root: QueryNode, stemmer: Stemmer): QueryStemming => ({
  applied: true,
  analyzer: stemmer.identity,
  terms: walkQuery(root)
    .filter(isStemmed)
    .flatMap(({ value }) => stemmer.explain(value, { query: true })),
})
const stemsNotReady = (state: StemsState | undefined, command: string | undefined): never => {
  const cli = command ? `${command} ` : ""
  const exact = "search exact forms with --exact or exact:"
  if (!state)
    throw new CliError(
      "validation_error",
      `this store has no stems yet — \`${cli}store migrate\` builds them, or ${exact}`,
      {
        reason: "index.not-ready",
        index: "message_stems",
      },
    )
  const details = {
    reason: "index.not-ready",
    index: "message_stems",
    cause: state.cause,
    done: state.filledThrough,
    total: state.watermark,
    pending: state.pending,
    built: state.built,
    wanted: state.wanted,
  }
  if (state.cause === "stemmer_changed")
    throw new CliError(
      "validation_error",
      `the stems were built by ${state.built}, and the store now asks for ${state.wanted} — run \`${cli}store rebuild\` (or \`${cli}store migrate\`), or ${exact}`,
      details,
    )
  if (state.cause === "stemmer_unknown")
    throw new CliError(
      "validation_error",
      `the store asks for stemmers this tool does not know — upgrade this tool, or ${exact}`,
      details,
    )
  const percent = Math.floor((Math.min(state.filledThrough, state.watermark) / Math.max(state.watermark, 1)) * 100)
  throw new CliError(
    "validation_error",
    `stems are ${percent}% built${state.pending > 0 ? `, ${state.pending} messages queued` : ""} — run \`${cli}store migrate\`, or ${exact}`,
    details,
  )
}
const indexNotReady = async (store: MessageStore, command: string | undefined): Promise<never> => {
  const state = await store.searchIndex.searchIndexState()
  const migrate = `\`${command ? `${command} ` : ""}store migrate\``
  const progress = !state
    ? "this store file has no word index yet"
    : state.pendingNormalization > 0
      ? `${state.pendingNormalization} messages still wait to be normalized before their words are indexed`
      : `the word index is about ${Math.floor((state.filledThrough / Math.max(state.watermark, 1)) * 100)}% built (message ${state.filledThrough} of ${state.watermark})`
  throw new CliError(
    "validation_error",
    `the word index is not ready: ${progress}. ${state ? `Each search builds a little more; ${migrate} finishes it now` : `${migrate} builds it`}. Searches without words (has:, kind:, date:) work meanwhile`,
    { reason: "index.not-ready" },
  )
}
export const coverageOf = async (
  store: MessageStore,
  { scopeAccounts, selectedChat }: Prepared,
  messenger: Partial<Pick<MessengerTraits, "app" | "history" | "historyOnDemand" | "provider">> = {},
): Promise<{ completeness: (ChatCompleteness & AccountKey)[]; coverage: SearchCoverage }> => {
  const completeness: (ChatCompleteness & AccountKey)[] = []
  const stats = new Map<string, Pick<ChatStats, "title" | "messages" | "newestAt">>()
  let inventoryComplete = scopeAccounts.length > 0
  // An import-only account holds what its import wrote: no fetch could add to it, so it says nothing of coverage.
  for (const selected of scopeAccounts.filter(({ provider }) => !isImportedProvider(provider))) {
    if (!(await store.sync.syncState(selected, CHAT_LIST_KEY))) {
      inventoryComplete = false
    }
    const chatIds = selectedChat
      ? selected.provider === selectedChat.account.provider && selected.account === selectedChat.account.account
        ? [selectedChat.chatId]
        : []
      : (await store.chats.chats(selected, {})).items.map(({ id }) => id)
    for (const chat of await store.chats.chatCompleteness(selected, chatIds))
      completeness.push({ ...chat, ...selected })
    const wanted = new Set(chatIds)
    for (const one of await store.chats.chatsNewest(selected))
      if (wanted.has(one.chatId)) stats.set(statKey(selected, one.chatId), one)
  }
  // Only this messenger's chats can be fetched by its command; another source's say nothing about it.
  const own = completeness.filter(({ provider }) => messenger.provider === undefined || provider === messenger.provider)
  const behind = (chat: ChatCompleteness) => chat.upToDate === false
  const needs = (chat: ChatCompleteness) => chat.state !== "complete" || chat.gaps || behind(chat)
  const recent = (chat: ChatCompleteness & AccountKey) => stats.get(statKey(chat, chat.chatId))?.newestAt ?? ""
  const attention = own
    .filter(needs)
    .sort((one, other) => recent(other).localeCompare(recent(one)))
    .slice(0, 10)
    .map((chat) => ({
      chatId: chat.chatId,
      title: stats.get(statKey(chat, chat.chatId))?.title ?? null,
      state: chat.state,
      gaps: chat.gaps,
      behind: behind(chat),
    }))
  const neverFetched = own.filter(({ state, imported }) => state === "unknown" && !imported).length
  const behindCount = own.filter(behind).length
  // A chat held back to a window stays partial for good, so only what a fetch would change is advised.
  const command = messenger.app?.command
  // One named chat, never `--all`: a download is the owner's call and stays bounded to what they approve.
  const syncChat = selectedChat ? (neverFetched || behindCount ? selectedChat : null) : (attention[0] ?? null)
  const next =
    command === undefined || !syncChat || !syncsOneChat(messenger)
      ? null
      : `${command} messages sync ${syncChat.chatId}`
  const state =
    selectedChat && completeness.length > 0 && completeness.every(({ state }) => state === "complete")
      ? "complete"
      : completeness.some(({ state }) => state !== "unknown")
        ? "partial"
        : "unknown"
  return {
    completeness,
    coverage: {
      state,
      lastSyncedAt: oldestFetch(completeness),
      inventoryComplete,
      accounts: scopeAccounts,
      ...(selectedChat ? { chat: selectedChat.chatId } : {}),
      coveredChats: completeness.length,
      messages: [...stats.values()].reduce((sum, one) => sum + one.messages, 0),
      chats: {
        complete: own.filter(({ state }) => state === "complete").length,
        partial: own.filter(({ state }) => state === "partial").length,
        neverFetched,
        behind: behindCount,
        withGaps: own.filter(({ gaps }) => gaps).length,
      },
      attention,
      next,
    },
  }
}
const statKey = (account: AccountKey, chatId: string) => JSON.stringify([account.provider, account.account, chatId])
const queryOf = (timezone: string, newest?: boolean, stemming?: QueryStemming): QueryMetadata => ({
  language: "lucene-v1",
  version: 1,
  fieldsVersion: FIELD_VERSION,
  presetVersion: PRESET_VERSION,
  timezone,
  order: newest ? "newest" : "relevance",
  ...(stemming ? { stemming } : {}),
})
/**
 * A 3+ letter piece inside a mail's subject finds it too (NEED-167 A), below every hit by words: `miner` finds
 * "AsicMinerValue". Plain words only, never with `exact`, which asks for the words as written.
 */
const withSubjectPieces = async (
  store: MessageStore,
  request: SearchQuery,
  mailAccounts: AccountKey[],
  found: Page<ScoredHit>,
): Promise<Page<ScoredHit>> => {
  const typed = request.exact || request.text === undefined ? undefined : plainQueryText(request.text)
  if (!mailAccounts.length || typed === undefined || found.items.length > request.limit) return found
  const room = request.limit - found.items.length
  const held = new Set(found.items.map(({ locator }) => locator))
  const pieces = (await store.queries.mailBySubject(typed, mailAccounts, room + 1)).filter(
    ({ locator }) => !held.has(locator),
  )
  if (!pieces.length) return found
  return { items: [...found.items, ...pieces.slice(0, room)], hasMore: found.hasMore || pieces.length > room }
}

export const searchLucene = async (
  store: MessageStore,
  account: AccountKey,
  request: SearchQuery,
  messenger: Partial<Pick<MessengerTraits, "savedChatId" | "app" | "history" | "provider">> & {
    env?: NodeJS.ProcessEnv
  } = {},
): Promise<SearchFound> => {
  const prepared = await prepareLucene(store, account, request, messenger)
  const execute = store.queries.matchQuery.bind(store.queries)
  const mailAccounts = prepared.scopeAccounts.filter(({ provider }) => provider === MAIL)
  let mailLeftOut: SkippedSource | undefined
  const inMailTables = async () => {
    try {
      return await execute({ ...prepared.execution, accounts: mailAccounts, corpus: "mail" })
    } catch (error) {
      // A messenger field (`kind:`, `topic:`) leaves mail out of a search that names messenger accounts too; any
      // other refusal (`*word*` over a large mailbox) is said, or the answer would look complete.
      if (request.kind !== "mail" && error instanceof CliError && error.code === "validation_error") {
        if (error.details.reason !== "query.unsupported-field")
          mailLeftOut = { source: MAIL, code: "validation_error", reason: error.message }
        return { items: [], hasMore: false }
      }
      throw error
    }
  }
  const byWords = !prepared.scopeAccounts.length
    ? { items: [], hasMore: false }
    : mailAccounts.length
      ? mergeMail(await execute(prepared.execution), await inMailTables(), request.limit, request.newest)
      : await execute(prepared.execution)
  const found = await withSubjectPieces(store, request, mailAccounts, byWords)
  // Coverage counts messenger chats fetched from a server; mail is imported whole, so for mail it says nothing.
  // `search all`'s lanes over the same chats share it: it lists every chat.
  const { completeness, coverage } =
    request.kind === "mail"
      ? { completeness: [], coverage: undefined }
      : await readOnce(
          request.reads,
          `coverage:${JSON.stringify([prepared.scopeAccounts, prepared.selectedChat ?? null])}`,
          () => coverageOf(store, prepared, messenger),
        )
  const items = await Promise.all(
    found.items.map(async (item) => {
      // A garbled spelling is not among the typed words, so the excerpt looks for it too.
      const garbled = item.corrections?.flatMap(({ to }) => to) ?? []
      const hit = withExcerpt(item, [request.text ?? "", ...garbled].join(" "))
      if (!request.context) return hit
      const locator = parseLocator(hit.locator)
      return {
        ...hit,
        context:
          (locator.provider === MAIL ? await mailAround(store, hit, request.context) : undefined) ??
          (await store.messages.around({ provider: locator.provider, account: locator.account }, hit.chatId, hit.id, {
            before: request.context,
            after: request.context,
          })),
      }
    }),
  )
  return {
    ...found,
    items,
    corrections: correctionsOf(found.items),
    wordsReady: prepared.wordsReady,
    stemsReady: prepared.stemsReady,
    completeness,
    query: queryOf(prepared.timezone, request.newest, prepared.stemming),
    ...(coverage ? { coverage } : {}),
    ...(prepared.skipped || mailLeftOut
      ? { skipped: [...(prepared.skipped ?? []), ...(mailLeftOut ? [mailLeftOut] : [])] }
      : {}),
    ...(request.kind === "mail"
      ? { accounts: mailAccounts.map(({ provider, account }) => ({ resource: "mail" as const, provider, account })) }
      : {}),
  }
}
/**
 * How many messages the query matches, mail included, each counted no further than `cap + 1`; `undefined` when only
 * the search itself could tell.
 */
export const countLucene = async (
  store: MessageStore,
  account: AccountKey,
  request: SearchQuery,
  messenger: Partial<Pick<MessengerTraits, "savedChatId" | "app">>,
  cap: number,
): Promise<number | undefined> => {
  const prepared = await prepareLucene(store, account, request, messenger)
  if (!prepared.scopeAccounts.length) return 0
  const count = (execution: QueryExecution) => store.queries.countMatches(execution, cap)
  const mailAccounts = prepared.scopeAccounts.filter(({ provider }) => provider === MAIL)
  const messages = await count(prepared.execution)
  let mail: number | undefined = 0
  if (mailAccounts.length)
    try {
      mail = await count({ ...prepared.execution, accounts: mailAccounts, corpus: "mail" })
    } catch (error) {
      if (!(request.kind !== "mail" && error instanceof CliError && error.code === "validation_error")) throw error
    }
  return messages === undefined || mail === undefined ? undefined : messages + mail
}
/** The garbled spellings voice-note hits were found through, one entry per query word. */
const correctionsOf = (items: ScoredHit[]): SearchFound["corrections"] => {
  const found = new Map<string, Set<string>>()
  for (const { corrections = [] } of items)
    for (const { from, to } of corrections)
      for (const word of to) found.set(from, (found.get(from) ?? new Set()).add(word))
  return [...found].map(([from, to]) => ({ from, to: [...to] }))
}
const QUERY_PAGE_LIMIT = 1000
const oldestFetch = (chats: ChatCompleteness[]): string | null =>
  chats.length === 0 || chats.some(({ fetchedAt }) => fetchedAt === null)
    ? null
    : (chats.map(({ fetchedAt }) => fetchedAt as string).sort()[0] as string)
/** A name pattern's leaf as an OR of one resolved leaf per fit, so every compiler still reads one sender or chat. */
const anyOf = <T>(
  node: Predicate,
  found: T[],
  resolution: (one: T) => NonNullable<ResolvedPredicate["resolution"]>,
): ResolvedNode => ({
  kind: "boolean",
  span: node.span,
  clauses: found.map((one) => ({
    occur: "should" as const,
    node: { ...node, operator: "term" as const, resolution: resolution(one) },
  })),
})

const requiresChat = (node: QueryNode, chat: QueryNode): boolean =>
  node === chat ||
  (node.kind === "boolean" && node.clauses.some((clause) => clause.occur === "must" && requiresChat(clause.node, chat)))

export type StatsGrouping = "chat" | "sender" | "day" | "hour"
export interface StatsRow {
  key: string
  name: string | null
  account?: AccountKey
  count: number
}
export interface MessageStats {
  refreshed?: SearchRefreshed
  by: StatsGrouping
  items: StatsRow[]
  total: number
  hasMore: boolean
  query: QueryMetadata
  coverage: SearchCoverage
  completeness: (ChatCompleteness & AccountKey)[]
}
/** Distinct matching messages counted by chat, sender, or calendar day/hour in the query's timezone. */
export const statsLucene = async (
  store: MessageStore,
  account: AccountKey,
  request: SearchQuery & { by: StatsGrouping },
  messenger: Partial<Pick<MessengerTraits, "savedChatId" | "app" | "history" | "provider">> = {},
): Promise<MessageStats> => {
  const prepared = await prepareLucene(store, account, request, messenger)
  const count = store.queries.countQuery.bind(store.queries)
  const { by } = request
  const calendar = by === "day" || by === "hour"
  const groups = prepared.scopeAccounts.length ? await count(prepared.execution, calendar ? "time" : by) : []
  let rows: StatsRow[]
  if (calendar) {
    const keyOf = calendarKey(prepared.timezone, by)
    const totals = new Map<string, number>()
    for (const { id, count } of groups) {
      const key = keyOf(Number(id))
      totals.set(key, (totals.get(key) ?? 0) + count)
    }
    rows = [...totals].sort(([a], [b]) => a.localeCompare(b)).map(([key, count]) => ({ key, name: null, count }))
  } else
    rows = groups
      .map(({ provider, account, id, name, outgoing, count }) => ({
        key: id ?? (outgoing ? "me" : "unknown"),
        name,
        ...(provider === undefined || account === undefined ? {} : { account: { provider, account } }),
        count,
      }))
      .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))
  const { completeness, coverage } = await coverageOf(store, prepared, messenger)
  return {
    by,
    items: rows.slice(0, request.limit),
    total: groups.reduce((sum, { count }) => sum + count, 0),
    hasMore: rows.length > request.limit,
    query: queryOf(prepared.timezone, request.newest, prepared.stemming),
    coverage,
    completeness,
  }
}
