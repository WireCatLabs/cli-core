import type { Chat, Id } from "../domain/models.js"
import type { AccountKey, MessageStore } from "../store/store.js"
import { estimateWindow, type Point, REQUEST_MS, type WindowEstimate, type WindowFacts } from "./backfill-estimate.js"
import type { ServiceDeps } from "./deps.js"
import { historyWindow } from "./history-limits.js"

const mutedNow = (chat: Chat, now: number) =>
  chat.muted === true && (chat.mutedUntil == null || Date.parse(chat.mutedUntil) > now)

/** The muted chats `--all` leaves out unless asked to read them; a chat kept in full (`--full-history`) is read. */
export const mutedSkips = async (deps: ServiceDeps, chats: Chat[], readMuted: boolean): Promise<Set<Id>> => {
  if (readMuted) return new Set()
  const now = Date.now()
  const muted = chats.filter((chat) => mutedNow(chat, now)).map((chat) => chat.id)
  if (muted.length === 0) return new Set()
  const shapes = await (await deps.store()).chats.historyShapes(await deps.account(), muted)
  return new Set(muted.filter((id) => shapes.get(id)?.included !== true))
}

export interface WindowOptions {
  limit: number
  pageSize: number
  pauseMs: number
  /** Epoch ms: messages sent before it are not wanted. */
  sinceMs?: number
  last?: number
  fullHistory?: boolean
  withMuted?: boolean
}

export type PricedChat = WindowEstimate & { chat: Id; title: string | null }

/** A group the history limits leave unread. */
export interface SkippedGroup {
  chat: Id
  title: string | null
  members: number
}

export interface WindowPrice {
  /** Chats priced: every stored chat `--all` would read, or the one named. */
  chats: number
  /** Sums over the chats with a price; `unpriced` chats are counted at one request each. */
  missing: number
  requests: number
  seconds: number
  /** The most runs one chat needs at this `--limit`. */
  runs: number
  /** Requests for the chat list itself, which `--all` reads first: 100 chats a page. */
  listRequests: number
  unpriced: number
  quiet: number
  held: number
  /** Biggest first; with `--all` the ten biggest. */
  items: PricedChat[]
  /** Counted as `messages sync --all` counts them. */
  limited: { groupTooLarge: number; olderThanWindow: number; muted: number }
  /** The groups the history limits leave unread, biggest first. */
  tooLarge: SkippedGroup[]
}

const BIGGEST = 10
/** The newest stored messages the chat's recent pace is read from. */
const PACE_SAMPLE = 200
const LIST_PAGE = 100

const pointOf = (message: { id: string; timestamp: string } | undefined): Point | undefined => {
  if (!message) return undefined
  const id = Number(message.id)
  const at = Date.parse(message.timestamp)
  return Number.isSafeInteger(id) && !Number.isNaN(at) ? { id, at } : undefined
}

const factsOf = async (
  store: MessageStore,
  account: AccountKey,
  chat: Chat,
  floor: number | undefined,
): Promise<WindowFacts> => {
  const ranges = await store.sync.ranges(account, chat.id)
  const recent = (await store.messages.messages(account, chat.id, { limit: PACE_SAMPLE })).items
  const newest = pointOf(recent.at(-1))
  const oldest = pointOf(recent[0])
  const perMs =
    newest && oldest && recent.length > 1 && newest.at > oldest.at
      ? (recent.length - 1) / (newest.at - oldest.at)
      : undefined
  const lastMessageAt = chat.lastMessageAt ? Date.parse(chat.lastMessageAt) : Number.NaN
  const top = newest && ranges.find((range) => range.from <= newest.id && newest.id <= range.to)
  const at = floor === undefined ? undefined : new Date(floor).toISOString()
  const beforeFloor =
    at === undefined
      ? undefined
      : pointOf(
          (await store.messages.messagesWindow(account, chat.id, { at, before: 2, after: 0 })).find(
            (one) => Date.parse(one.timestamp) < (floor as number),
          ),
        )
  const heldTop = async () => {
    if (floor !== undefined || !top) return 0
    const inSample = recent.filter((one) => Number(one.id) >= top.from).length
    if (inSample < recent.length) return inSample
    const [first] = await store.messages
      .around(account, chat.id, String(top.from), { before: 0, after: 0 })
      .catch(() => [])
    return first ? store.messages.countMessages(account, chat.id, { since: first.timestamp }) : inSample
  }
  return {
    ranges,
    ...(newest ? { newest } : {}),
    ...(Number.isNaN(lastMessageAt) ? {} : { lastMessageAt }),
    ...(perMs === undefined ? {} : { perMs }),
    heldSince: at === undefined ? 0 : await store.messages.countMessages(account, chat.id, { since: at }),
    ...(beforeFloor ? { beforeFloor } : {}),
    heldTop: await heldTop(),
  }
}

/**
 * **What `messages sync` narrowed by `--since-time` or `--last` would still fetch, from the store alone** — one chat,
 * or every stored chat as `--all` walks them: muted ones left out, the history limits applied. Chats the store has
 * never listed are not counted.
 */
export const priceWindow = async (
  deps: ServiceDeps,
  chats: Chat[],
  options: WindowOptions & { all: boolean },
): Promise<WindowPrice> => {
  const store = await deps.store()
  const account = await deps.account()
  const now = Date.now()
  const muted = options.all ? await mutedSkips(deps, chats, options.withMuted ?? deps.historyMuted ?? false) : new Set()
  const read = chats.filter((chat) => !muted.has(chat.id))
  const shapes = await store.chats.historyShapes(
    account,
    read.map((chat) => chat.id),
  )
  const limits = options.fullHistory ? undefined : deps.historyLimits
  const groupTooLarge: SkippedGroup[] = []
  let olderThanWindow = 0
  const priced: PricedChat[] = []
  const pacing = {
    page: options.pageSize,
    maxPages: Math.ceil(options.limit / options.pageSize),
    pauseMs: options.pauseMs,
  }
  for (const chat of read) {
    const shape = shapes.get(chat.id) ?? { kind: chat.kind, participantsCount: chat.participantsCount ?? null }
    const window = limits && !shapes.get(chat.id)?.included ? historyWindow(shape, limits, now) : undefined
    if (window && "skip" in window) {
      groupTooLarge.push({ chat: chat.id, title: chat.title, members: window.members })
      continue
    }
    let floor = options.sinceMs
    if (window && floor !== undefined && window.keepFrom > floor) {
      floor = window.keepFrom
      olderThanWindow += 1
    }
    const lastAt = chat.lastMessageAt ? Date.parse(chat.lastMessageAt) : Number.NaN
    const estimate =
      floor !== undefined && lastAt < floor
        ? estimateWindow({ ranges: [], heldSince: 0, heldTop: 0, lastMessageAt: lastAt }, { floor, ...pacing })
        : estimateWindow(await factsOf(store, account, chat, floor), {
            ...(floor === undefined ? {} : { floor }),
            ...(options.last === undefined ? {} : { last: options.last }),
            ...pacing,
          })
    priced.push({ chat: chat.id, title: chat.title, ...estimate })
  }
  const count = (basis: WindowEstimate["basis"]) => priced.filter((one) => one.basis === basis).length
  const listRequests = options.all ? Math.max(1, Math.ceil(chats.length / LIST_PAGE)) : 0
  const unpriced = count("unpriced")
  const requests = priced.reduce((sum, one) => sum + (one.requests ?? 1), 0) + listRequests
  return {
    chats: priced.length,
    missing: priced.reduce((sum, one) => sum + (one.missing ?? 0), 0),
    requests,
    seconds: Math.round(
      priced.reduce((sum, one) => sum + (one.seconds ?? 0), 0) +
        ((unpriced + listRequests) * (options.pauseMs + REQUEST_MS)) / 1000,
    ),
    runs: priced.reduce((most, one) => Math.max(most, one.runs ?? 1), 0),
    listRequests,
    unpriced,
    quiet: count("quiet"),
    held: count("held"),
    items: priced
      .filter((one) => !options.all || (one.missing ?? 0) > 0)
      .sort((one, other) => (other.missing ?? 0) - (one.missing ?? 0))
      .slice(0, options.all ? BIGGEST : undefined),
    limited: { groupTooLarge: groupTooLarge.length, olderThanWindow, muted: muted.size },
    tooLarge: groupTooLarge.sort((one, other) => other.members - one.members),
  }
}
