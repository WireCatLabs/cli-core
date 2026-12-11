import { parseLocator } from "../domain/locator.js"
import type { MessageStore } from "../store/store.js"
import { contentStems, stemsIn } from "./excerpt.js"
import type { SearchAllItem, SearchAllRecordItem, SearchAllRequest, SearchedResource } from "./search-all.js"

/** What wcat passes as `stretch` when `--limit` is not given: the default page, which holds `DEFAULT_PAGE_HITS`. */
export const STRETCH_HITS = 25

/**
 * The hits a page at the default limit holds, in rank order, whatever chat they come from. A cap per chat with a fold
 * line hid the answer on 10 of 65 real-data questions, and in 7 agent sessions no agent ran the fold's command; 20
 * lines with no cap showed the answer on 53 of the 65, against 50 with the cap and 46 with 10 lines (2026-12-11).
 */
export const DEFAULT_PAGE_HITS = 20

/**
 * The owner's own messages that get slots of their own under a first page. A question about what the owner said, did
 * or paid finds its answer in his messages, which groups and channels outnumber (stage-2 misses 7, F1, H1, F13).
 */
export const OWN_HITS = 2

/** How far under the page's best score an owner's message may be and still take its slot. */
export const OWN_MARGIN = 0.1

/** A messenger message's chat: `msg:<provider>/<account>/<chat>/<id>` without its id. */
export const chatKeyOf = (item: SearchAllItem): string | undefined =>
  item.kind === "message" && item.ref.startsWith("msg:") ? item.ref.slice(0, item.ref.lastIndexOf("/")) : undefined

export interface PageOptions {
  offset: number
  limit: number
  /** Set when the caller's limit is the default: the page holds at least `DEFAULT_PAGE_HITS`. */
  stretch?: number | undefined
}

export interface Page {
  items: SearchAllItem[]
  /** Where the next page starts in the ordered list. */
  next: number
}

/** The page cut from the ordered hits, in their order; a default page holds `DEFAULT_PAGE_HITS`. */
export const pageOf = (ordered: readonly SearchAllItem[], { offset, limit, stretch }: PageOptions): Page => {
  const items = ordered.slice(offset, offset + (stretch === undefined ? limit : Math.max(limit, DEFAULT_PAGE_HITS)))
  return { items, next: offset + items.length }
}

/**
 * The owner's own messages not on the page yet, after it: each scored within `OWN_MARGIN` of the page's best by the
 * same model, or, on a page no model scored, found by words.
 */
export const withOwnSlots = (
  page: Page,
  own: readonly SearchAllItem[],
  ownScores: ReadonlyMap<string, number>,
  scores: ReadonlyMap<string, number>,
): SearchAllItem[] => {
  const onPage = new Set(page.items.map(({ ref }) => ref))
  const scored = page.items.map(({ ref }) => scores.get(ref)).filter((one): one is number => Number.isFinite(one))
  const best = scored.length ? scored.reduce((top, one) => Math.max(top, one)) : undefined
  const near = (item: SearchAllItem) => {
    const score = ownScores.get(item.ref)
    if (best === undefined) return item.foundBy.includes("words")
    return score !== undefined && score >= best - OWN_MARGIN
  }
  return [...page.items, ...own.filter((item) => !onPage.has(item.ref) && near(item)).slice(0, OWN_HITS)]
}

/** A query that names a sender already says whose messages it wants; `--exact`, `--quick` and the server read as asked. */
export const ownLane = (request: SearchAllRequest, offset: number, searched: readonly SearchedResource[]) =>
  request.own !== false &&
  offset === 0 &&
  !request.exact &&
  !request.quick &&
  request.backend !== "server" &&
  searched.includes("messages") &&
  !/(?:^|[\s(+-])(?:from|to):/iu.test(request.text)

/** Content words of the query an event's title must hold to be named beside a page it ranked below. */
export const ALSO_TITLE_WORDS = 2

/**
 * A short calendar event holds few words, so a full page of long records outranks it in `search all` although its
 * title names what was asked (an event at rank 3 of its own kind sat past 30 of the merged list, 2026-12-06). One line
 * beside the page names it; a slot on the page would push out the tenth hit, which held the answer as often.
 */
export const eventBelow = (
  events: readonly SearchAllRecordItem[],
  page: readonly SearchAllItem[],
  query: string,
): SearchAllRecordItem | undefined => {
  const shown = new Set(page.map(({ ref }) => ref))
  const wanted = contentStems(query)
  if (wanted.size < ALSO_TITLE_WORDS) return undefined
  return events.find(
    (event) =>
      !shown.has(event.ref) &&
      event.foundBy.some((by) => by !== "meaning") &&
      stemsIn(event.title ?? "", wanted).size >= ALSO_TITLE_WORDS,
  )
}

/**
 * A private chat's message says who wrote to whom: its title is the other side's name, so a line of the owner's under
 * it read as theirs (stage-2 misses H12, F13). One lookup per chat on the page.
 */
export const withDirections = async (store: MessageStore, items: SearchAllItem[]): Promise<SearchAllItem[]> => {
  const kinds = new Map<string, string | undefined>()
  const out: SearchAllItem[] = []
  for (const item of items) {
    const chat = chatKeyOf(item)
    if (chat === undefined || item.kind !== "message" || item.title === null) {
      out.push(item)
      continue
    }
    if (!kinds.has(chat)) {
      const at = parseLocator(item.ref)
      kinds.set(chat, await store.chats.chatKind({ provider: at.provider, account: at.account }, at.chat))
    }
    const record = item as SearchAllRecordItem
    out.push(
      kinds.get(chat) === "dialog"
        ? { ...record, direction: record.senderIsMe ? `me → ${item.title}` : `${record.from?.name || item.title} → me` }
        : item,
    )
  }
  return out
}
