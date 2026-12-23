import { setTimeout as sleep } from "node:timers/promises"
import { CliError } from "@wirecat/cli-base"
import type { Chat, ChatKind, Id, Message } from "../domain/models.js"
import { shownDay } from "../domain/moment.js"
import type { ActionableError } from "../domain/recovery.js"
import { storeBusy } from "../errors/failures.js"
import { capability, type MessengerAdapter, type ThreadRefresh, type ThreadRoot } from "../ports/messenger.js"
import type { Fetching } from "../ports/traits.js"
import { typedCommand } from "../runs/scope.js"
import type { LeftChats } from "../store/chats.js"
import {
  type AccountKey,
  type ChatStats,
  fetchedKey,
  historyStartKey,
  type MessageStore,
  type Range,
} from "../store/store.js"
import { type Estimate, estimateBackfill } from "./backfill-estimate.js"
import { mutedSkips, priceWindow, type WindowOptions, type WindowPrice } from "./backfill-window.js"
import { actionable, batchProgress } from "./batch.js"
import type { ServiceDeps } from "./deps.js"
import { type ChatShape, historyWindow } from "./history-limits.js"
import { storedChatId } from "./message-resolution.js"
import { patiently } from "./patience.js"
import { type CatchUpOptions, type CatchUpResult, catchUpSearch, validateCatchUp } from "./search-catchup.js"

/** NEED-505 A: a messenger that pushes its history answers a request for older messages later, through `serve`. */
const pushed = (deps: ServiceDeps, what: string) => {
  if (deps.reads === "store") {
    throw new CliError(
      "validation_error",
      `${what} asks for older history, and this messenger pushes its history instead — keep ` +
        `\`${typedCommand(deps.messenger.app.command, "serve")}\` running`,
    )
  }
}

const priceable = (deps: ServiceDeps) => {
  pushed(deps, "--dry-run")
  if ((deps.messenger.fetching ?? FETCHING).orderBy === "time") {
    throw new CliError(
      "validation_error",
      "--dry-run counts the message ids missing between what is held; this messenger's ids do not count messages",
    )
  }
}

/** The most messages a provider hands out per history request — Telegram's cap. */
export const PAGE = 100

/** How `messages sync` reads a messenger's history, where it says nothing of its own. */
export const FETCHING: Fetching = { page: PAGE, maxPageSize: PAGE, pause: "1s", maxPages: 10, orderBy: "id" }

/**
 * What a held stretch is keyed by, for `messages sync` and `download --all` alike: the message id, or its
 * send time in milliseconds. Not a safe integer means the messenger's ids do not order a chat.
 */
export const keyOf =
  (fetching: Fetching = FETCHING) =>
  (message: Message): number =>
    fetching.orderBy === "time" ? Date.parse(message.timestamp) : Number(message.id)

export interface FetchOptions {
  catchUp?: CatchUpOptions | false
  onRequest?: () => void
  window?: { from: number; to: number }
  /** Messages in this run. */
  limit: number
  /** Messages per request. */
  pageSize: number
  pauseMs: number
  /** Stop after the page that reaches a message older than this, epoch milliseconds. */
  sinceMs?: number
  /** Stop once the store holds this many of the chat's newest messages. */
  last?: number
  note: (message: string) => void
  stop: AbortSignal
  onPage: (progress: { fetched: number; chatId: string; oldest: number }) => void
  /** `fetchAll` only: once the chat list is read, then after each chat, current or not; counts across every chat. */
  onChat?: (progress: { chats: number; done: number; fetched: number }) => void
  /** Past the history limits for this chat (`--full-history`). */
  fullHistory?: boolean
  /** `fetchAll` only: read muted chats too (`--with-muted`); `history_muted` decides when unset. */
  withMuted?: boolean
  /** The chat's kind and size as the messenger lists it, for a chat the store does not hold yet. */
  shape?: ChatShape
}

/** A type, not an interface: a job keeps it as a plain record. */
export type Fetched = {
  issue?: ActionableError
  resume?: { before?: string }
  prepared?: CatchUpResult
  windowComplete?: boolean
  requests?: number
  chat: Id | null
  fetched: number
  complete: boolean
  ranges: Range[]
  reachedSince?: true
  reachedLast?: true
  stopped?: true
  /** The history limits stopped this read: a group too large to read, or the window's start reached. */
  limited?: "group_too_large" | "older_than_window"
}

const done = (one: { complete: boolean; error?: string; stopped?: true }) => one.complete && !one.error && !one.stopped

export type FetchedAll = {
  batch?: ReturnType<ReturnType<typeof batchProgress>["result"]>
  chats: number
  fetched: number
  /** Every chat reached the window or its start, and the run was not stopped. */
  complete: boolean
  stopped?: true
  items: {
    chat: Id
    title: string | null
    fetched: number
    complete: boolean
    /** Nothing was asked: the store already held this chat to its newest message and as far back as the run wanted. */
    current?: true
    stopped?: true
    error?: string
    issue?: ActionableError
    limited?: "group_too_large" | "older_than_window"
  }[]
  /**
   * How many chats the history limits left unread (big groups) or read only to the window's start, and how many muted
   * chats were not read (`history_muted`); those are not in `chats` or `items`.
   */
  limited?: { groupTooLarge: number; olderThanWindow: number; muted?: number }
}

/** The local store of messages: what it holds, filling it from the messenger, and reading it out. */
export interface ArchiveService {
  /** Per chat, or for one: what is stored, and the stretches held completely. From the store alone. */
  status(chat?: string): Promise<(ChatStats & { held: Range[] })[]>
  /** The stretches held of a chat already found by id. */
  held(chatId: Id): Promise<Range[]>
  /** One chat's stored messages, oldest first, and its title. */
  /** `since` is an ISO time: only what was sent then or later. */
  export(
    chat: string,
    options?: { since?: string },
  ): Promise<{ account: AccountKey; title: string; messages: Message[] }>
  /** The chats an export to a folder covers: those named, or every stored chat, of these kinds if given. */
  exportable(options: { chats?: string[]; kinds?: readonly ChatKind[] }): Promise<{
    account: AccountKey
    chats: { id: Id; title: string | null }[]
  }>
  /**
   * A chat's messages for an export to a folder: every stored one, or with `after` (an earlier
   * `mark`) only what changed since, with the ids deleted since. `mark` is taken before reading, so
   * a message saved during the read shows again next time rather than never.
   */
  changes(chatId: Id, after?: string): Promise<{ messages: Message[]; deleted: Id[]; mark: string }>
  /** What a full fetch would still cost, from the store alone. */
  estimate(
    chat: string,
    options: { limit: number; pageSize: number; pauseMs: number },
  ): Promise<Estimate & { chat: Id }>
  /** What a fetch narrowed by `sinceMs` or `last` would still cost, one chat or every stored one; from the store alone. */
  estimateWindow(chat: string | undefined, options: WindowOptions): Promise<WindowPrice>
  /**
   * A chat's history into the store, newest to oldest, **resumable**: after every page the stretch
   * it covered is recorded, so a stop loses nothing and the next run jumps over what is held. Keyed
   * by `keyOf`: whole-number ids, or send times where the messenger orders by time.
   */
  fetch(chat: string, options: FetchOptions): Promise<Fetched>
  /**
   * Every chat of the account, most recently active first, each as `fetch` would — the run that
   * prepares the archive for search. A chat that fails is counted and the run goes on.
   */
  fetchAll(options: FetchOptions): Promise<FetchedAll>
  /** The chats this account has left, with their messages; `clear` deletes them. From the store alone. */
  left(options?: { clear?: boolean }): Promise<LeftChats>
}

export const archiveService = (deps: ServiceDeps): ArchiveService => {
  const found = async (chat: string) => {
    const store = await deps.store()
    const account = await deps.account()
    return { store, account, chatId: await storedChatId(deps.messenger, chat, store, account, { includeLeft: true }) }
  }

  return {
    status: async (chat) => {
      const store = await deps.store()
      const account = await deps.account()
      const only =
        chat === undefined ? undefined : await storedChatId(deps.messenger, chat, store, account, { includeLeft: true })
      const stats = await store.chats.chatStats(account, only)
      return Promise.all(stats.map(async (one) => ({ ...one, held: await store.sync.ranges(account, one.chatId) })))
    },

    held: async (chatId) => (await deps.store()).sync.ranges(await deps.account(), chatId),

    left: async (options) => (await deps.store()).chats.leftChats(await deps.account(), options),

    export: async (chat, { since } = {}) => {
      const { store, account, chatId } = await found(chat)
      const window = { limit: Number.MAX_SAFE_INTEGER, ...(since === undefined ? {} : { since }) }
      return {
        account,
        title: (await store.chats.chatStats(account, chatId))[0]?.title ?? chatId,
        messages: (await store.messages.messages(account, chatId, window)).items,
      }
    },

    exportable: async ({ chats, kinds }) => {
      const store = await deps.store()
      const account = await deps.account()
      if (chats !== undefined && chats.length > 0) {
        const named = await Promise.all(
          chats.map((chat) => storedChatId(deps.messenger, chat, store, account, { includeLeft: true })),
        )
        const titles = new Map((await store.chats.chatStats(account)).map((one) => [one.chatId, one.title]))
        return { account, chats: [...new Set(named)].map((id) => ({ id, title: titles.get(id) ?? null })) }
      }
      const stored = (await store.chats.chats(account, {})).items
      return {
        account,
        chats: stored
          .filter((chat) => kinds === undefined || kinds.includes(chat.kind))
          .map(({ id, title }) => ({ id, title })),
      }
    },

    changes: async (chatId, after) => {
      const store = await deps.store()
      const account = await deps.account()
      const mark = new Date().toISOString()
      if (after !== undefined) return { ...(await store.messages.changes(account, chatId, after)), mark }
      const { items } = await store.messages.messages(account, chatId, { limit: Number.MAX_SAFE_INTEGER })
      return { messages: items, deleted: [], mark }
    },

    estimateWindow: async (chat, options) => {
      priceable(deps)
      if (chat === undefined) {
        const stored = (await (await deps.store()).chats.chats(await deps.account(), {})).items
        stored.sort((one, other) => (other.lastMessageAt ?? "").localeCompare(one.lastMessageAt ?? ""))
        return priceWindow(deps, stored, { ...options, all: true })
      }
      const { store, account, chatId } = await found(chat)
      const one = (await store.chats.chats(account, { includeLeft: true })).items.find((each) => each.id === chatId)
      if (!one) throw new CliError("not_found", `no stored chat ${chatId}`)
      return priceWindow(deps, [one], { ...options, all: false })
    },

    estimate: async (chat, { limit, pageSize, pauseMs }) => {
      priceable(deps)
      const { store, account, chatId } = await found(chat)
      const newest = Number((await store.messages.messages(account, chatId, { limit: 1 })).items[0]?.id)
      return {
        chat: chatId,
        ...estimateBackfill({
          ranges: await store.sync.ranges(account, chatId),
          held: (await store.chats.chatStats(account, chatId))[0]?.messages ?? 0,
          newest: Number.isSafeInteger(newest) ? newest : undefined,
          page: pageSize,
          maxPages: Math.ceil(limit / pageSize),
          pauseMs,
        }),
      }
    },

    fetch: async (chat, options) => {
      const requested = options.catchUp ?? (deps.searchCatchUp ? {} : undefined)
      if (requested) validateCatchUp(deps, requested)
      const asks = deps.reads !== "store" || deps.messenger.historyOnDemand === true
      if (deps.withConnection && !deps.offline && asks)
        return deps.withConnection((adapter) =>
          archiveService({ ...deps, withConnection: undefined, connection: async () => adapter }).fetch(chat, options),
        )
      if (!asks) pushed(deps, "`messages sync`")
      options.stop.throwIfAborted()
      const connection = await deps.connection()
      const history = capability(connection, "history", "read a chat's history")
      const self = connection.self()
      if (self === null) throw new CliError("authentication_error", "not logged in — nothing to fetch for")
      if (self !== (await deps.account()).account)
        throw new CliError("authentication_error", "the connection belongs to another account")
      if (options.stop.aborted) return { chat: null, fetched: 0, complete: false, ranges: [], stopped: true }
      const store = await deps.store()
      const account = { provider: deps.messenger.provider, account: self }
      const limit = await limitOf(deps, store, account, chat, options)
      if (limit?.skip) {
        await recordSkip(store, account, limit.chatId, { reason: "group_too_large", members: limit.skip.members })
        return { chat: limit.chatId ?? null, fetched: 0, complete: false, ranges: [], limited: "group_too_large" }
      }
      const windowed =
        limit?.keepFrom !== undefined && !(limit.keepFrom <= (options.sinceMs ?? Number.NEGATIVE_INFINITY))
      const roots: PagedRoots = new Map()
      const startedAt = Date.now()
      const fetched = await fetchInto({
        history: async (window) => {
          const page = await history(chat, { ...window, reactions: false, save: false })
          if (refreshes(connection) && !options.window && page.items[0])
            pagedRoots(roots, await connection.threadRootsIn(page.items[0].chatId, page.items), window.before)
          return page
        },
        store,
        account,
        fetching: deps.messenger.fetching ?? FETCHING,
        ...options,
        ...(windowed ? { sinceMs: limit.keepFrom } : {}),
      })
      const replies =
        fetched.chat && !options.window
          ? await savedReplies(connection, store, account, fetched.chat, { roots, startedAt }, options.stop)
          : 0
      const read = replies > 0 ? { ...fetched, fetched: fetched.fetched + replies } : fetched
      const result: Fetched = windowed && read.reachedSince ? { ...read, limited: "older_than_window" as const } : read
      if (result.limited && limit?.keepFrom !== undefined)
        await recordSkip(store, account, result.chat ?? limit.chatId, {
          reason: "older_than_window",
          keptFrom: new Date(limit.keepFrom).toISOString(),
        })
      return requested && result.chat
        ? { ...result, prepared: await catchUpSearch(deps, result.chat, requested, options.stop) }
        : result
    },

    fetchAll: async (options) => {
      if (deps.withConnection && !deps.offline && deps.reads !== "store")
        return deps.withConnection((adapter) =>
          archiveService({ ...deps, withConnection: undefined, connection: async () => adapter }).fetchAll(options),
        )
      pushed(deps, "`messages sync --all`")
      const connection = await deps.connection()
      const list = capability(connection, "chats", "list its chats")
      const listed: Chat[] = []
      for (let offset = 0; ; ) {
        const page = await patiently(() => list({ offset, limit: 100 }), options.note, options.stop)
        listed.push(...page.items)
        offset += page.items.length
        if (!page.hasMore || page.items.length === 0) break
      }
      listed.sort((one, other) => (other.lastMessageAt ?? "").localeCompare(one.lastMessageAt ?? ""))
      const muted = await mutedSkips(deps, listed, options.withMuted ?? deps.historyMuted ?? false)
      const chats = listed.filter((chat) => !muted.has(chat.id))
      const own = archiveService({ ...deps, withConnection: undefined, connection: async () => connection })
      const answer: FetchedAll = { chats: chats.length, fetched: 0, complete: false, items: [] }
      if (muted.size > 0) answer.limited = { groupTooLarge: 0, olderThanWindow: 0, muted: muted.size }
      const batch = batchProgress(deps.env)
      const catchingUp = Boolean(options.catchUp ?? deps.searchCatchUp)
      const upToDate = heldToNewest(await deps.store(), await deps.account(), deps.messenger.fetching ?? FETCHING, {
        ...options,
        catchUp: catchingUp ? (options.catchUp ?? {}) : false,
        threads: connection.threadReplies !== undefined || refreshes(connection),
      })
      const finished = () =>
        options.onChat?.({ chats: chats.length, done: answer.items.length, fetched: answer.fetched })
      finished()
      for (const chat of chats) {
        if (options.stop.aborted || batch.stopped) {
          answer.stopped = true
          break
        }
        if (await upToDate(chat)) {
          answer.items.push({ chat: chat.id, title: chat.title, fetched: 0, complete: true, current: true })
          finished()
          continue
        }
        try {
          const one = await own.fetch(chat.id, {
            ...options,
            shape: { kind: chat.kind, participantsCount: chat.participantsCount ?? null },
          })
          if (one.limited) {
            answer.limited ??= { groupTooLarge: 0, olderThanWindow: 0 }
            if (one.limited === "group_too_large") answer.limited.groupTooLarge += 1
            else answer.limited.olderThanWindow += 1
          }
          if (one.issue) batch.fail(chat.id, "history", one.issue)
          else batch.ok()
          answer.fetched += one.fetched
          answer.items.push({
            chat: chat.id,
            title: chat.title,
            fetched: one.fetched,
            // Reaching the window is what --all asked for; older history was not.
            complete:
              one.complete || one.reachedSince === true || one.reachedLast === true || one.limited !== undefined,
            ...(one.limited ? { limited: one.limited } : {}),
            ...(one.issue ? { error: one.issue.code, issue: one.issue } : {}),
            ...(one.stopped ? { stopped: true as const } : {}),
          })
        } catch (error) {
          // The stop is the run's, not this chat's: it ends the walk instead of being counted as a failure.
          if (options.stop.aborted) {
            answer.stopped = true
            break
          }
          const issue = batch.fail(chat.id, "history", error)
          answer.items.push({ chat: chat.id, title: chat.title, fetched: 0, complete: false, error: issue.code, issue })
        }
        finished()
      }
      if (batch.failed > 0) answer.batch = batch.result()
      answer.complete = !answer.stopped && answer.items.length === chats.length && answer.items.every(done)
      return answer
    },
  }
}

/**
 * Where the history limits stop this chat's read: not at all for a group above the cap, else at the window's start.
 * None for a lifted chat or without limits. A chat the store does not hold yet is judged by the shape the list gave.
 */
const limitOf = async (
  deps: ServiceDeps,
  store: MessageStore,
  account: AccountKey,
  chat: string,
  options: FetchOptions,
): Promise<{ chatId?: Id; keepFrom?: number; skip?: { members: number } } | undefined> => {
  if (!deps.historyLimits || options.fullHistory) return undefined
  const chatId = await storedChatId(deps.messenger, chat, store, account, { includeLeft: true }).catch(() => undefined)
  const stored = chatId === undefined ? undefined : (await store.chats.historyShapes(account, [chatId])).get(chatId)
  if (stored?.included) return undefined
  const window = historyWindow(stored ?? options.shape, deps.historyLimits, Date.now())
  return {
    ...(chatId === undefined ? {} : { chatId }),
    ...("skip" in window ? { skip: { members: window.members } } : { keepFrom: window.keepFrom }),
  }
}

/** A read the limits stopped, for `store status` and the answers that say not all is there; the count is unknown. */
const recordSkip = async (
  store: MessageStore,
  account: AccountKey,
  chatId: Id | null | undefined,
  skip: { reason: "group_too_large"; members: number } | { reason: "older_than_window"; keptFrom: string },
) => {
  if (!chatId) return
  const at = new Date().toISOString()
  await store.chats.recordHistorySkips(
    account,
    new Map([[chatId, { ...skip, messages: 0, oldestAt: at, newestAt: at, unread: true }]]),
  )
}

/** One page of a chat's history, older than `before` when it is given. `fetchInto` saves it. */
export type HistoryPage = (window: {
  limit: number
  before?: string
}) => Promise<{ items: Message[]; hasMore: boolean }>

export interface FetchInto extends FetchOptions {
  history: HistoryPage
  store: MessageStore
  account: AccountKey
  fetching: Fetching
}

/** The fetch loop, over any history and store: the personal account's service and a bot's command share it. */
export const abortable = async <T>(read: () => Promise<T>, signal: AbortSignal): Promise<T> => {
  signal.throwIfAborted()
  let listener: () => void = () => {}
  const interrupted = new Promise<never>((_resolve, reject) => {
    listener = () => reject(signal.reason ?? new DOMException("history read aborted", "AbortError"))
    signal.addEventListener("abort", listener, { once: true })
  })
  try {
    return await Promise.race([read(), interrupted])
  } finally {
    signal.removeEventListener("abort", listener)
  }
}

export const fetchInto = async ({
  history,
  store,
  account,
  fetching,
  limit,
  pageSize,
  pauseMs,
  sinceMs,
  last,
  note,
  stop,
  onPage,
  window,
  onRequest,
}: FetchInto): Promise<Fetched> => {
  if (window && (!Number.isSafeInteger(window.from) || !Number.isSafeInteger(window.to + 1) || window.from > window.to))
    throw new CliError("validation_error", "invalid history window")
  const byTime = fetching.orderBy === "time"
  const keyed = keyOf(fetching)
  let before =
    window === undefined
      ? undefined
      : byTime
        ? new Date(window.to + (fetching.beforeInclusive ? 0 : 1)).toISOString()
        : String(window.to + 1)
  let requests = 0
  let windowComplete = false
  let chatId: Id | undefined
  let top: number | undefined
  let fetched = 0
  // By time a page reaches back into the moment the last one ended at, so its ids repeat.
  const seen = new Set<Id>()
  let idle = 0
  let reachedStart = false
  let reachedSince = false
  let reachedLast = false
  let issue: ActionableError | undefined
  // Thrown, never an `issue`: a page the store refused must not end as a partial success.
  const saved = (chat: Id, items: Message[], seenAt: number, held?: Range) =>
    store.messages.saveHistoryPage(account, chat, items, { seenAt, ...(held ? { held } : {}) }).catch((error) => {
      throw storeBusy(error)
    })

  while (fetched < limit && !stop.aborted) {
    let page: Awaited<ReturnType<HistoryPage>>
    let seenAt = 0
    try {
      page = await patiently(
        () => {
          requests += 1
          onRequest?.()
          seenAt = Date.now()
          const read = () => history({ limit: Math.min(pageSize, limit - fetched), ...(before ? { before } : {}) })
          return window ? abortable(read, stop) : read()
        },
        note,
        stop,
      )
    } catch (error) {
      if (stop.aborted) break
      issue = actionable(error)
      // Before the first page there is nothing to resume, and only a wait is worth reporting as partial.
      if (chatId === undefined && !issue.retryable) throw error
      break
    }
    const first = page.items[0]
    if ((page as { partial?: boolean }).partial) {
      if (first) await saved(first.chatId, page.items, seenAt)
      break
    }
    if (!first) {
      if (window === undefined) reachedStart = true
      break
    }
    chatId ??= first.chatId
    const keys = page.items.map(keyed)
    if (keys.some((key) => !Number.isSafeInteger(key))) {
      throw new CliError(
        "validation_error",
        "this messenger's message ids do not order a chat, so it cannot fetch its history",
      )
    }
    const low = Math.min(...keys)
    top ??= window?.to ?? Math.max(...keys)
    const fresh = page.items.filter((message) => !seen.has(message.id)).length
    for (const message of page.items) seen.add(message.id)
    fetched += fresh
    // This run's pages are contiguous, so everything from `low` to its first message is held.
    const coveredFrom = window === undefined ? low : Math.max(window.from, low + (byTime && page.hasMore ? 1 : 0))
    windowComplete = window !== undefined && (low < window.from || (!byTime && low === window.from))
    const covered = window && windowComplete ? window : { from: coveredFrom, to: top }
    const held = (await saved(chatId, page.items, seenAt, covered.from <= covered.to ? covered : undefined)) ?? {
      from: low,
      to: top,
    }
    if (window && windowComplete) {
      onPage({ fetched, chatId, oldest: window.from })
      break
    }
    if (window === undefined && before === undefined)
      await store.sync.setSyncState(account, fetchedKey(chatId), String(top))
    onPage({ fetched, chatId, oldest: held.from })
    // Nothing new: by id the messenger ignored `before`; by time a second such page did after the step past.
    // Repeats do not count towards the limit, so without this the run would never end.
    idle = fresh === 0 ? idle + 1 : 0
    if (idle > (byTime ? 1 : 0) || (window !== undefined && byTime && fresh === 0)) break
    if (!page.hasMore) {
      if (window === undefined) reachedStart = true
      break
    }
    if (sinceMs !== undefined && page.items.some((message) => Date.parse(message.timestamp) < sinceMs)) {
      reachedSince = true
      break
    }
    const oldestAt = page.items.reduce(
      (at, message) => (message.timestamp < at ? message.timestamp : at),
      first.timestamp,
    )
    const fromAt = held.from === low ? oldestAt : await timeOfKey(store, account, chatId, held.from, byTime, oldestAt)
    if (last !== undefined && (await store.messages.countMessages(account, chatId, { since: fromAt })) >= last) {
      reachedLast = true
      break
    }
    // Two messages can share a millisecond, and the page may have ended between them: ask up to and including
    // it. A page with nothing new means that moment holds a whole page, so step past it rather than loop.
    const boundary = window === undefined ? held.from : low
    before = byTime
      ? new Date(boundary + (fresh > 0 && !(window && fetching.beforeInclusive) ? 1 : 0)).toISOString()
      : String(boundary)
    note(`${fetched} messages so far, back to ${shownDay(fromAt)}`)
    const wait = fetching.jitter ? pauseMs * (1 + Math.random()) : pauseMs
    await sleep(wait, undefined, { signal: stop }).catch(() => {})
  }

  const ranges = chatId === undefined ? [] : await store.sync.ranges(account, chatId)
  // What a search says about completeness: a stretch held from the chat's very first message.
  if (reachedStart && chatId !== undefined && ranges[0]) {
    await store.sync.setSyncState(account, historyStartKey(chatId), String(ranges[0].from))
  }
  return {
    chat: chatId ?? null,
    fetched,
    complete: reachedStart && ranges.length === 1,
    ranges,
    ...(issue ? { issue, resume: { ...(before === undefined ? {} : { before }) } } : {}),
    ...(window === undefined ? {} : { windowComplete, requests }),
    ...(reachedSince ? { reachedSince: true as const } : {}),
    ...(reachedLast ? { reachedLast: true as const } : {}),
    ...(stop.aborted ? { stopped: true as const } : {}),
  }
}

/**
 * Whether `--all` may pass a chat without asking for its newest page (PERF-37): the chat list says no message came
 * after the newest stored one, that message is inside a held stretch, and the stretch already reaches as far back
 * as this run would go — the chat's first message, or `--since`. Edits to old messages are not seen by a rerun
 * either way; `serve` records those.
 */
const heldToNewest =
  (store: MessageStore, account: AccountKey, fetching: Fetching, options: FetchOptions & { threads: boolean }) =>
  async (chat: Chat): Promise<boolean> => {
    // A new reply to an old thread moves neither the newest stored message nor, on every messenger, the chat's last.
    if (options.threads || options.window || options.catchUp || options.last !== undefined) return false
    const lastAt = Date.parse(chat.lastMessageAt ?? "")
    if (Number.isNaN(lastAt)) return false
    const [newest] = (await store.messages.messages(account, chat.id, { limit: 1 }).catch(() => ({ items: [] }))).items
    if (!newest || Date.parse(newest.timestamp) < lastAt) return false
    const ranges = await store.sync.ranges(account, chat.id)
    const top = ranges.reduce<Range | undefined>(
      (best, range) => (best && best.to >= range.to ? best : range),
      undefined,
    )
    const key = keyOf(fetching)(newest)
    if (!top || key > top.to || key < top.from) return false
    if (ranges.length === 1 && (await store.sync.syncState(account, historyStartKey(chat.id))) !== undefined)
      return true
    if (options.sinceMs === undefined) return false
    const startedAt = Date.parse(await timeOfKey(store, account, chat.id, top.from, fetching.orderBy === "time", ""))
    return !Number.isNaN(startedAt) && startedAt < options.sinceMs
  }

/**
 * Until when, in epoch milliseconds, a chat is held with nothing missing since `floorMs`; undefined when no stretch
 * shows that. Read off the held stretches, which only a history read marks: a message saved live says nothing of the
 * ones before it, since a failed save, a `watch` or a too long gap may have lost them.
 */
export const heldUntil = async (
  store: MessageStore,
  account: AccountKey,
  chatId: Id,
  floorMs: number,
  fetching: Fetching = FETCHING,
): Promise<number | undefined> => {
  const ranges = await store.sync.ranges(account, chatId)
  if (ranges.length === 0) return undefined
  const at = new Date(floorMs).toISOString()
  const [before] = await store.messages.messagesWindow(account, chatId, { at, before: 1, after: 0 })
  const start = before
    ? keyOf(fetching)(before)
    : Number((await store.sync.syncState(account, historyStartKey(chatId)))?.value)
  const range = ranges.find(({ from, to }) => from <= start && start <= to)
  if (!range) return undefined
  const until = Date.parse(await timeOfKey(store, account, chatId, range.to, fetching.orderBy === "time", ""))
  return Number.isNaN(until) ? undefined : until
}

const threadsKey = (chatId: Id): string => `threads:${chatId}`

const refreshes = (connection: MessengerAdapter): connection is MessengerAdapter & ThreadRefresh =>
  connection.threadRootsIn !== undefined &&
  connection.recentThreadRoots !== undefined &&
  connection.rootReplies !== undefined

/** The roots this run's history pages showed; `whole` once one came from a page older than the chat's newest. */
type PagedRoots = Map<Id, ThreadRoot & { whole: boolean }>

const pagedRoots = (into: PagedRoots, roots: readonly ThreadRoot[], before: string | undefined) => {
  for (const root of roots)
    into.set(root.id, { ...root, whole: before !== undefined || into.get(root.id)?.whole === true })
}

/** `since` is this machine's clock, a reply's time the messenger's: the overlap keeps one sent while they differ. */
const THREAD_CLOCK_SKEW_MS = 60_000

/**
 * The replies a messenger's history pages leave out, saved without a held stretch: they say nothing of the history
 * around them. `since` is when the last read of them started: before its history pages, so a reply sent while they
 * were read is asked for again.
 */
const savedReplies = async (
  connection: MessengerAdapter,
  store: MessageStore,
  account: AccountKey,
  chatId: Id,
  { roots, startedAt }: { roots: PagedRoots; startedAt: number },
  stop: AbortSignal,
): Promise<number> => {
  if (stop.aborted) return 0
  const stored = Number((await store.sync.syncState(account, threadsKey(chatId)))?.value)
  const point = Number.isFinite(stored) ? stored : undefined
  const batches = refreshes(connection)
    ? refreshedThreads(connection, chatId, roots, point, stop)
    : connection.threadReplies
      ? await readyBatches(connection.threadReplies(chatId, point === undefined ? {} : { since: point }))
      : undefined
  if (!batches) return 0
  let saved = 0
  for await (const replies of batches) {
    if (replies.length > 0)
      await store.messages.saveMessages(account, chatId, replies, { via: "history", seenAt: startedAt })
    saved += replies.length
    // The point moves only once every batch is saved, so a stopped run reads them again.
    if (stop.aborted) return saved
  }
  await store.sync.setSyncState(account, threadsKey(chatId), String(startedAt))
  return saved
}

// Awaited first: the flood wrapper turns every adapter method async, so batches arrive inside a promise.
const readyBatches = async (
  answer: Promise<Message[] | AsyncIterable<Message[]>> | AsyncIterable<Message[]>,
): Promise<AsyncIterable<Message[]> | Message[][]> => {
  const ready = await answer
  return Symbol.asyncIterator in ready ? ready : [ready]
}

/** One thread at a time, so each is saved as it comes: the roots the pages showed, then the messenger's recent ones. */
async function* refreshedThreads(
  connection: ThreadRefresh,
  chatId: Id,
  roots: PagedRoots,
  point: number | undefined,
  stop: AbortSignal,
): AsyncGenerator<Message[]> {
  const after = point === undefined ? undefined : point - THREAD_CLOCK_SKEW_MS
  const all = new Map(roots)
  for (const root of await connection.recentThreadRoots(chatId)) {
    const paged = all.get(root.id)
    all.set(root.id, {
      ...root,
      lastReplyAt: newest(paged?.lastReplyAt, root.lastReplyAt),
      whole: paged?.whole ?? false,
    })
  }
  for (const root of all.values()) {
    if (stop.aborted) return
    const replied = Date.parse(root.lastReplyAt ?? "")
    if (after !== undefined && !root.whole && !(replied > after)) continue
    yield* await readyBatches(
      connection.rootReplies(chatId, root.id, after === undefined || root.whole ? {} : { after }),
    )
  }
}

const newest = (one: string | undefined, other: string | undefined): string | undefined =>
  one === undefined || (other !== undefined && Date.parse(other) > Date.parse(one)) ? other : one

/** When the message a held stretch starts at was sent: by time the key is the time; by id, the stored message says. */
const timeOfKey = async (
  store: MessageStore,
  account: AccountKey,
  chatId: Id,
  key: number,
  byTime: boolean,
  fallback: string,
): Promise<string> => {
  if (byTime) return new Date(key).toISOString()
  const [message] = await store.messages.around(account, chatId, String(key), { before: 0, after: 0 }).catch(() => [])
  return message?.timestamp ?? fallback
}
