import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CliError } from "@wirecat/cli-base"
import type { Chat, Id, MessageHit } from "../domain/models.js"
import { capability, type MessengerAdapter, type ServerQuery } from "../ports/messenger.js"
import type { QueryExecution, ResolvedPredicate } from "../search/lucene/resolved.js"
import { type Backend, type ServiceCapability, serviceCallsOf, windowOf } from "../search/service-query.js"
import { type AccountKey, type MessageStore, openStore } from "../store/store.js"
import type { ServiceDeps } from "./deps.js"
import { withExcerpt } from "./excerpt.js"
import type { FoundMessage, SearchFound, SearchQuery } from "./messages.js"
import { accountOf, keyOf, MAX_SEARCH_OFFSET, searchStore } from "./messages-archive-search.js"
import { prepareLucene } from "./messages-search.js"

export const SERVER_SEARCH_KEY = "messages.server-search"
/**
 * `textBytes`: a mail candidate is read up to this many bytes, its headers and text; one cut short is stored partial
 * and the next sync reads it whole.
 */
export const SERVER_BOUNDS = { timeMs: 5_000, perCall: 100, maxCalls: 3, textBytes: 262_144 }
export const DEFAULT_BACKEND = "both"
export type { Backend }
export interface ServerOptions {
  timeMs?: number
}
export type ServerSkip =
  | "unsupported"
  | "pushed_history"
  | "offline"
  | "not_allowed"
  | "other_accounts"
  | "no_words"
  | "needs_chat"
export interface ServerSearched {
  backend: "server" | "both"
  skipped: ServerSkip | null
  calls: number
  returned: number
  /** Messages the store did not hold before this search. */
  new: number
  failed: {
    chat: string | null
    reason: "rate_limited" | "search_failed" | "time_or_abort_bound"
    /** The messenger's error by its keys alone, such as a missing permission: its words may carry private detail. */
    error?: { code: string; reason?: string }
  }[]
  /** Candidates stored from their first `SERVER_BOUNDS.textBytes`, without the attachments; a sync reads them whole. */
  partial?: number
  complete: boolean
}
export type HitSource = "archive" | "server" | "both"
export interface ServerStep {
  report: ServerSearched
  /** `chat id`/`message id` of each message the server returned → whether the store held it already. */
  sources: Map<string, "server" | "both">
}

const keysOf = (error: CliError) => {
  const { reason } = error.details
  return { code: error.code, ...(typeof reason === "string" ? { reason } : {}) }
}

export const sourceKey = (chatId: Id, id: Id) => JSON.stringify([chatId, id])

type Branch = { words: string[] } & Omit<ServerQuery, "text">

const merge = (one: Branch, other: Branch): Branch | undefined => {
  if (one.chat !== undefined && other.chat !== undefined && one.chat !== other.chat) return undefined
  if (one.from !== undefined && other.from !== undefined && one.from !== other.from) return undefined
  const chat = one.chat ?? other.chat
  const from = one.from ?? other.from
  const minDate = Math.max(one.minDate ?? -Infinity, other.minDate ?? -Infinity)
  const maxDate = Math.min(one.maxDate ?? Infinity, other.maxDate ?? Infinity)
  return {
    words: [...one.words, ...other.words],
    ...(chat === undefined ? {} : { chat }),
    ...(from === undefined ? {} : { from }),
    ...(Number.isFinite(minDate) ? { minDate } : {}),
    ...(Number.isFinite(maxDate) ? { maxDate } : {}),
  }
}

const sameAccount = (one: AccountKey, other: AccountKey) =>
  one.provider === other.provider && one.account === other.account

// The server reads words, one chat, one sender and a date range; the strict local query decides the rest.
const serverReads = (account: AccountKey): ServiceCapability<ResolvedPredicate, Branch> => ({
  fields: {
    text: ["term", "phrase"],
    exact: ["term", "phrase"],
    chat: ["term", "phrase"],
    from: ["term", "phrase"],
    date: ["term", "range"],
  },
  maxCalls: SERVER_BOUNDS.maxCalls,
  all: { words: [] },
  leaf: (node) => {
    if (node.field === "text" || node.field === "exact") return { words: node.value === "" ? [] : [node.value] }
    const { chat, sender, date } = node.resolution ?? {}
    // Another account's chat holds nothing this account's server can return.
    if (chat) return sameAccount(chat.account, account) ? { words: [], chat: chat.chatId } : undefined
    if (sender?.provider === account.provider) return { words: [], from: sender.id }
    if (date) {
      const { from, to } = windowOf(date)
      return {
        words: [],
        ...(from === undefined ? {} : { minDate: from }),
        ...(to === undefined ? {} : { maxDate: to }),
      }
    }
    // `from:me` and the like: nothing the server filters, so the call is not narrowed.
    return { words: [] }
  },
  both: merge,
  sends: ({ words }) => words.length > 0,
})

const asQuery = ({ words, from, ...rest }: Branch): ServerQuery => ({
  text: words.join(" "),
  ...rest,
  ...(from !== undefined && rest.chat !== undefined ? { from } : {}),
})

const refusal: Record<ServerSkip, string> = {
  unsupported: "this messenger's server cannot search messages — use --backend archive",
  pushed_history: "this messenger's server cannot search messages — use --backend archive",
  offline: "--backend server needs the network — not with --offline",
  not_allowed: "the server search is not allowed by this profile",
  other_accounts: "the server searches only the account this runs as",
  no_words: "--backend server needs words to send to the server",
  needs_chat: "this messenger's server searches one chat at a time — name it with chat:",
}

const BOUND = Symbol("bound")

/** What the server returned, before anything is written anywhere. */
interface Asked extends ServerStep {
  store: MessageStore
  account: AccountKey
  execution: QueryExecution
  /** Each chat a hit is in, as the server gave it. */
  chats: Map<Id, Chat>
  /** Every hit the server returned, held or not, by chat. */
  hits: Map<Id, MessageHit[]>
}

/**
 * Asks the messenger's server for candidates, within the time bound, and writes nothing. `both`, the default, falls
 * back to the archive with a reason — silently when it was not typed; only an explicit `server` refuses. A reply
 * that comes after the time bound is dropped unread.
 */
const askServer = async (deps: ServiceDeps, request: SearchQuery): Promise<Asked | ServerStep | undefined> => {
  const backend = request.backend ?? DEFAULT_BACKEND
  if (backend === "archive") return undefined
  // Unasked, a search the server cannot take is just the archive's, with nothing to report.
  const quiet = request.backend === undefined
  const timeMs = request.server?.timeMs ?? SERVER_BOUNDS.timeMs
  if (!Number.isSafeInteger(timeMs) || timeMs < 1 || timeMs > 60_000)
    throw new CliError("validation_error", "the server time takes a whole number of milliseconds from 1 to 60000")
  const report: ServerSearched = { backend, skipped: null, calls: 0, returned: 0, new: 0, failed: [], complete: true }
  const sources = new Map<string, "server" | "both">()
  const skip = (reason: ServerSkip): ServerStep | undefined => {
    if (quiet) return undefined
    if (backend === "server")
      throw new CliError(reason === "not_allowed" ? "permission_error" : "validation_error", refusal[reason], {
        reason,
      })
    return { report: { ...report, skipped: reason, complete: false }, sources }
  }
  if (!deps.messenger.serverSearch) return skip("unsupported")
  if (deps.reads === "store") return skip("pushed_history")
  if (deps.offline) return skip("offline")
  const guardRequest = { chatId: null, kind: "reaction" as const, key: SERVER_SEARCH_KEY }
  // Never asked, as sync-first: over MCP an `ask` goes ahead, and the server search needs `allow` or `readonly`.
  try {
    deps.guard.check(guardRequest, { reserve: false })
  } catch (error) {
    if (backend === "server") throw error
    return skip("not_allowed")
  }
  const store = await deps.store()
  const account = await deps.account()
  const { execution } = await prepareLucene(store, account, request, deps.messenger)
  if (!execution.accounts.some((one) => sameAccount(one, account))) return skip("other_accounts")
  const scoped = execution.chat
    ? sameAccount(execution.chat.account, account)
      ? { words: [], chat: execution.chat.chatId }
      : undefined
    : { words: [] }
  if (!scoped) return skip("other_accounts")
  const { calls, complete } = serviceCallsOf(execution.root, serverReads(account), scoped)
  if (!calls.length) return skip("no_words")
  if (deps.messenger.serverSearch === "chat" && calls.some(({ chat }) => chat === undefined)) return skip("needs_chat")
  if (!complete) report.complete = false
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeMs)
  const stop = request.signal ? AbortSignal.any([request.signal, controller.signal]) : controller.signal
  const bound = new Promise<typeof BOUND>((resolve) => {
    if (stop.aborted) resolve(BOUND)
    stop.addEventListener("abort", () => resolve(BOUND), { once: true })
  })
  const pending = new Set(calls)
  const found: { items: MessageHit[]; chats: Chat[] }[] = []
  let open = true
  const fail = (branch: Branch, reason: ServerSearched["failed"][number]["reason"], error?: unknown) => {
    pending.delete(branch)
    report.complete = false
    report.failed.push({
      chat: branch.chat ?? null,
      reason,
      ...(error instanceof CliError ? { error: keysOf(error) } : {}),
    })
  }
  const ask = async (adapter: MessengerAdapter) => {
    const search = capability(adapter, "searchMessages", "search messages on its server")
    await Promise.all(
      calls.map(async (branch) => {
        if (!open) return
        report.calls += 1
        try {
          const page = await search(asQuery(branch), { limit: SERVER_BOUNDS.perCall, signal: stop })
          if (!open) return
          pending.delete(branch)
          if (page.hasMore) report.complete = false
          found.push(page)
        } catch (error) {
          if (!open) return
          fail(
            branch,
            error instanceof CliError && error.code === "rate_limited" ? "rate_limited" : "search_failed",
            error,
          )
        }
      }),
    )
  }
  try {
    const run = deps.withConnection ? deps.withConnection(ask) : deps.connection().then(ask)
    const outcome = await Promise.race([
      run.then(
        () => "done" as const,
        () => "failed" as const,
      ),
      bound,
    ])
    open = false
    for (const branch of [...pending]) fail(branch, outcome === "failed" ? "search_failed" : "time_or_abort_bound")
  } finally {
    open = false
    clearTimeout(timer)
  }
  const chats = new Map(found.flatMap(({ chats }) => chats).map((chat) => [chat.id, chat]))
  const hits = new Map<Id, MessageHit[]>()
  for (const hit of found.flatMap(({ items }) => items)) {
    const key = sourceKey(hit.chatId, hit.id)
    if (sources.has(key)) continue
    report.returned += 1
    const held = await store.messages.message(account, hit.id, { chatId: hit.chatId })
    sources.set(key, held ? "both" : "server")
    if (!held) report.new += 1
    hits.set(hit.chatId, [...(hits.get(hit.chatId) ?? []), hit])
  }
  return { report, sources, store, account, execution, chats, hits }
}

/** As many finds as the server search reads: every call's newest. */
const SERVER_FINDS = SERVER_BOUNDS.maxCalls * SERVER_BOUNDS.perCall

const asMessages = (hits: MessageHit[]) => hits.map(({ chatTitle: _, ...message }) => message)

/**
 * The strict query over the server's finds the store lacks, in a scratch store deleted before this returns. The
 * query was resolved against the real store, and resolves chats and senders to the messenger's own ids, so it runs
 * on the scratch store unchanged. Discovery, which keeps no resolved form, reads the scratch store as it would the
 * real one.
 */
const decideUnstored = async (asked: Asked, request: SearchQuery, deps: ServiceDeps): Promise<FoundMessage[]> => {
  const fresh = new Map<Id, MessageHit[]>()
  for (const [chatId, hits] of asked.hits) {
    const unheld = hits.filter(({ id }) => asked.sources.get(sourceKey(chatId, id)) === "server")
    if (unheld.length) fresh.set(chatId, unheld)
  }
  if (!fresh.size) return []
  const folder = mkdtempSync(join(tmpdir(), "messenger-server-finds-"))
  try {
    const scratch = await openStore({ path: join(folder, "finds.db"), warn: () => {} })
    try {
      const stemmers = await asked.store.searchIndex.stemmers()
      if (stemmers) await scratch.searchIndex.saveStemmers(stemmers)
      const chats: Chat[] = []
      for (const chatId of fresh.keys()) {
        const served = asked.chats.get(chatId)
        const kind = await asked.store.chats.chatKind(asked.account, chatId)
        const title = await asked.store.chats.chatTitle(asked.account, chatId)
        if (served) chats.push({ ...served, ...(kind ? { kind } : {}), ...(title ? { title } : {}) })
      }
      if (chats.length) await scratch.chats.saveChats(asked.account, chats)
      for (const [chatId, hits] of fresh)
        await scratch.messages.saveMessages(asked.account, chatId, asMessages(hits), { via: "search" })
      await scratch.searchIndex.fillSearchIndex()
      await scratch.searchIndex.fillStems()
      const items = request.discover
        ? (
            await searchStore(
              scratch,
              asked.account,
              { ...request, backend: "archive", limit: SERVER_FINDS, offset: 0, context: 0 },
              deps.messenger,
            )
          ).items
        : (await scratch.queries.matchQuery({ ...asked.execution, limit: SERVER_FINDS })).items.map((item) =>
            withExcerpt(item, request.text ?? ""),
          )
      // The scratch store's score ranks against a handful of messages, so it says nothing beside the real store's.
      // A chat the server named on a hit alone is not in the scratch store, so its title comes from the hit.
      const titles = new Map([...fresh.values()].flat().map((hit) => [hit.chatId, hit.chatTitle]))
      return items.map(({ score: _, context: _context, thread: _thread, followUps: _later, ...hit }: FoundMessage) => ({
        ...hit,
        chatTitle: hit.chatTitle ?? titles.get(hit.chatId) ?? null,
        source: "server" as const,
        ingested: false as const,
      }))
    } finally {
      await scratch.close()
    }
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

export interface ServerFinds extends ServerStep {
  /** The server's finds the store does not hold that the strict query accepts, newest call first. None is stored. */
  unstored: FoundMessage[]
}

/**
 * Asks the messenger's server and writes nothing: a search is a read (owner's ruling, 2026-11-29; wirecat#928). The
 * finds the store lacks are decided by the same strict query in a scratch store; `messages sync --query` stores them.
 */
export const searchServer = async (deps: ServiceDeps, request: SearchQuery): Promise<ServerFinds | undefined> => {
  const asked = await askServer(deps, request)
  if (!asked) return undefined
  if (!("hits" in asked)) return { ...asked, unstored: [] }
  return { report: asked.report, sources: asked.sources, unstored: await decideUnstored(asked, request, deps) }
}

/**
 * The targeted sync: asks the server as `searchServer` does and stores what it returned, so a strict query on the
 * store sees it. Saved `via: "search"`, so the sync's position and coverage stay where they were.
 */
export const syncServer = async (deps: ServiceDeps, request: Omit<SearchQuery, "backend">): Promise<ServerStep> => {
  const asked = await askServer(deps, { ...request, backend: "server" })
  if (!asked) throw new Error("a server-only request always asks the server")
  if (!("hits" in asked)) return asked
  const { store, account } = asked
  // A hit's chat carries no unread count or last activity, so it only fills in a chat the store lacks.
  const unknown: Chat[] = []
  for (const [chatId, chat] of asked.chats)
    if (!(await store.messages.messages(account, chatId, { limit: 1 })).items.length) unknown.push(chat)
  if (unknown.length) await store.chats.saveChats(account, unknown)
  for (const [chatId, hits] of asked.hits)
    await store.messages.saveMessages(account, chatId, asMessages(hits), { via: "search" })
  return { report: asked.report, sources: asked.sources }
}

/**
 * The store's part of a search the server was asked for, and how its page joins the server's. The finds the store
 * lacks come first: they are what a search of the store alone would miss, and their scratch-store scores cannot be
 * ranked beside the store's. Paging runs over them, then over the store's hits. `--backend server` reads in the
 * store only what it already held of the server's answer.
 */
export const besideServer = (
  server: ServerFinds | undefined,
  account: AccountKey,
  query: SearchQuery,
): { query: SearchQuery; merge: (found: SearchFound) => SearchFound } => {
  const waiting = server?.unstored ?? []
  const offset = query.offset ?? 0
  const unstored = waiting.slice(offset, offset + query.limit)
  const room = query.limit - unstored.length
  const only =
    query.backend === "server" && server
      ? [...server.sources].flatMap(([key, held]) => {
          if (held !== "both") return []
          const [chatId, id] = JSON.parse(key) as [Id, Id]
          return [{ ...account, chatId, id }]
        })
      : undefined
  const archiveOffset = Math.max(0, offset - waiting.length)
  const asked: SearchQuery = {
    ...query,
    ...(only ? { only } : {}),
    ...(waiting.length ? { limit: Math.max(room, 1) } : {}),
    ...(waiting.length && (archiveOffset || query.offset !== undefined) ? { offset: archiveOffset } : {}),
  }
  const merge = (found: SearchFound): SearchFound => {
    if (!waiting.length) return found
    const hasMore = found.items.length > room || (found.hasMore && room > 0) || offset + query.limit < waiting.length
    const { nextOffset: _, ...rest } = found
    return {
      ...rest,
      items: [...unstored, ...found.items.slice(0, room)],
      hasMore,
      ...(found.total ? { total: { ...found.total, value: found.total.value + waiting.length } } : {}),
      ...(hasMore && offset + query.limit <= MAX_SEARCH_OFFSET ? { nextOffset: offset + query.limit } : {}),
    }
  }
  return { query: asked, merge }
}

/** The server answers for the account it runs as only; another account's message with the same ids is the archive's. */
export const withServer = <T extends SearchFound>(found: T, account: AccountKey, server?: ServerStep): T =>
  server
    ? {
        ...found,
        server: server.report,
        items: found.items.map((hit) => ({
          ...hit,
          source:
            (keyOf(accountOf(hit)) === keyOf(account) && server.sources.get(sourceKey(hit.chatId, hit.id))) ||
            "archive",
        })),
      }
    : found
