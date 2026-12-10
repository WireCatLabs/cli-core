import { parseLocator } from "../domain/locator.js"
import type { MessageStore } from "../store/store.js"
import { contentStems, stemsIn } from "./excerpt.js"
import type { SearchAllItem, SearchAllRecordItem, SearchAllRequest, SearchedResource } from "./search-all.js"

/**
 * How many hits of one chat a page shows; the rest of that chat fold into one line under the last one shown. Channels
 * and busy groups took 9 of 10 lines and left the private chat that answered off the page (stage-2 misses, 2026-12-09).
 */
export const CHAT_HITS = 3

/**
 * The chat that holds the page's best hit shows up to this many: when one busy group is where the asked thing was
 * discussed, three of its lines cut the answer off and agents did not run the fold's command (real-data round 3, H20).
 */
export const TOP_CHAT_HITS = 5

/** The most hits a page stretches to while they score close to its first ones. */
export const STRETCH_HITS = 25

/**
 * How far under the page's best score a hit past the asked limit may be and still join the page. On the synthetic
 * benchmark store the first 30 hits of a question spread over 0.03 to 0.2 of cosine; 0.03 keeps only a tight head.
 */
export const STRETCH_MARGIN = 0.03

/** A fall this large between two hits in a row ends the stretch: what follows is about something else. */
export const STRETCH_DROP = 0.015

/** The text a stretched page may hold in all, so a long page costs at most about twice a usual one. */
export const STRETCH_CHARS = 8_000

/**
 * The owner's own messages that get slots of their own under a first page. A question about what the owner said, did
 * or paid finds its answer in his messages, which groups and channels outnumber (stage-2 misses 7, F1, H1, F13).
 */
export const OWN_HITS = 2

/** How far under the page's best score an owner's message may be and still take its slot. */
export const OWN_MARGIN = 0.1

/** A messenger message's chat: `msg:<provider>/<account>/<chat>/<id>` without its id. Mail threads fold by template. */
export const chatKeyOf = (item: SearchAllItem): string | undefined =>
  item.kind === "message" && item.ref.startsWith("msg:") ? item.ref.slice(0, item.ref.lastIndexOf("/")) : undefined

export interface PageOptions {
  offset: number
  limit: number
  /** The most hits the page may stretch to; at `limit` or below it never stretches. */
  stretch?: number | undefined
  /** Each hit's score where the merge gave it one: a meaning cosine, or the one its source's rank put it under. */
  scores: ReadonlyMap<string, number>
  /**
   * False for a search scoped to one chat: it is what a fold's command runs, so its pages list the chat's hits in
   * order and a fold would only name the same command again.
   */
  fold?: boolean
}

export interface Page {
  items: SearchAllItem[]
  /** Where the next page starts in the ordered list. */
  next: number
  /** Per chat that folded hits: how many of its hits past the page's own, from the whole ordered list. */
  folded: Map<string, number>
  /** The chat of the page's best hit, which may show `TOP_CHAT_HITS`. */
  top?: string
}

const bestOf = (scores: readonly number[]): number | undefined =>
  scores.length ? scores.reduce((best, one) => Math.max(best, one)) : undefined

const capOf = (chat: string, top: string | undefined) => (chat === top ? TOP_CHAT_HITS : CHAT_HITS)

/**
 * The page cut from the ordered hits: at most `CHAT_HITS` of one chat (`TOP_CHAT_HITS` of the best hit's), the next
 * chat's hit taking the place of a folded one, then, when asked, more hits while each scores within `STRETCH_MARGIN`
 * of the page's best, falls by less than `STRETCH_DROP` from the hit before and the page's text stays under
 * `STRETCH_CHARS`. A folded hit is never lost: its chat's count says how many, and the line under the chat's last
 * hit lists them.
 */
export const pageOf = (
  ordered: readonly SearchAllItem[],
  { offset, limit, stretch, scores, fold }: PageOptions,
): Page => {
  const items: SearchAllItem[] = []
  const shown = new Map<string, number>()
  const first = ordered[offset]
  const top = first === undefined ? undefined : chatKeyOf(first)
  const cap = (chat: string) => (fold === false ? Number.POSITIVE_INFINITY : capOf(chat, top))
  const full = (item: SearchAllItem) => {
    const chat = chatKeyOf(item)
    return chat !== undefined && (shown.get(chat) ?? 0) >= cap(chat)
  }
  const take = (item: SearchAllItem) => {
    items.push(item)
    const chat = chatKeyOf(item)
    if (chat !== undefined) shown.set(chat, (shown.get(chat) ?? 0) + 1)
  }
  let at = offset
  for (; at < ordered.length && items.length < limit; at++) {
    const item = ordered[at] as SearchAllItem
    if (!full(item)) take(item)
  }
  if (items.length < limit) {
    // No other hits to take a folded one's place: a search scoped to one chat keeps its page whole.
    const onPage = new Set(items)
    const back = ordered.slice(offset, at).filter((item) => !onPage.has(item))
    for (const item of back.slice(0, limit - items.length)) take(item)
    const rank = new Map(ordered.map((item, index) => [item, index]))
    items.sort((a, b) => (rank.get(a) ?? 0) - (rank.get(b) ?? 0))
  }
  if (stretch !== undefined && stretch > limit && items.length === limit) {
    // A hit with no score (a person's chat, a lane with no model) neither sets the bar nor ends the page.
    const scored = items.map(({ ref }) => scores.get(ref)).filter((one): one is number => Number.isFinite(one))
    const best = bestOf(scored)
    let last = scored.at(-1)
    let chars = items.reduce((sum, item) => sum + item.text.length, 0)
    for (; best !== undefined && last !== undefined && at < ordered.length && items.length < stretch; at++) {
      const item = ordered[at] as SearchAllItem
      if (full(item)) continue
      const score = scores.get(item.ref)
      if (
        score === undefined ||
        !Number.isFinite(score) ||
        score < best - STRETCH_MARGIN ||
        last - score > STRETCH_DROP ||
        chars + item.text.length > STRETCH_CHARS
      )
        break
      take(item)
      last = score
      chars += item.text.length
    }
  }
  const onPage = new Set(items.map(({ ref }) => ref))
  const folded = new Map<string, number>()
  for (const item of ordered.slice(offset)) {
    const chat = chatKeyOf(item)
    if (chat === undefined || onPage.has(item.ref) || (shown.get(chat) ?? 0) < cap(chat)) continue
    folded.set(chat, (folded.get(chat) ?? 0) + 1)
  }
  return { items, next: at, folded, ...(top === undefined ? {} : { top }) }
}

/**
 * The owner's own messages not on the page yet, after it: each scored within `OWN_MARGIN` of the page's best by the
 * same model, or, on a page no model scored, found by words. A chat already at `CHAT_HITS` lines takes none.
 */
export const withOwnSlots = (
  page: Page,
  own: readonly SearchAllItem[],
  ownScores: ReadonlyMap<string, number>,
  scores: ReadonlyMap<string, number>,
): SearchAllItem[] => {
  const onPage = new Set(page.items.map(({ ref }) => ref))
  const perChat = new Map<string, number>()
  for (const item of page.items) {
    const chat = chatKeyOf(item)
    if (chat !== undefined) perChat.set(chat, (perChat.get(chat) ?? 0) + 1)
  }
  const scored = page.items.map(({ ref }) => scores.get(ref)).filter((one): one is number => Number.isFinite(one))
  const best = bestOf(scored)
  const near = (item: SearchAllItem) => {
    const score = ownScores.get(item.ref)
    if (best === undefined) return item.foundBy.includes("words")
    return score !== undefined && score >= best - OWN_MARGIN
  }
  const added = own
    .filter((item) => !onPage.has(item.ref) && near(item))
    .filter((item) => {
      const chat = chatKeyOf(item)
      if (chat === undefined) return true
      const held = perChat.get(chat) ?? 0
      if (held >= capOf(chat, page.top)) return false
      perChat.set(chat, held + 1)
      return true
    })
    .slice(0, OWN_HITS)
  return [...page.items, ...added]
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

const shellQuoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`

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

/**
 * The folded count and the command that lists a chat's hits, on the last hit the page shows of that chat. `query` is
 * the text as the search read it (`plainQuery`'s output), so the command repeats the same reading.
 */
export const withFolds = (
  items: SearchAllItem[],
  folded: ReadonlyMap<string, number>,
  query: string,
  command: string | undefined,
): SearchAllItem[] => {
  const last = new Map<string, number>()
  items.forEach((item, index) => {
    const chat = chatKeyOf(item)
    if (chat !== undefined && folded.has(chat)) last.set(chat, index)
  })
  return items.map((item, index) => {
    const chat = chatKeyOf(item)
    const count = chat === undefined ? undefined : folded.get(chat)
    if (chat === undefined || count === undefined || last.get(chat) !== index) return item
    const { provider, account, chat: id } = parseLocator(item.ref)
    // The account in the chat's name keeps the command on the hit's own chat, whatever --source the search had.
    // The chat first: after the question, a `/` or `"` the question left open paired with the chat's own and the
    // command failed (`query.unclosed-literal`) while the page promised its hits.
    const words = `chat:"${`${provider}/${account}/${id}`.replaceAll('"', '\\"')}" ${query}`
    // `search all` again, not `search messages`: the count holds meaning hits, which only the same lanes find again.
    const line = `${command ?? "wcat"} search all ${shellQuoted(words)} --only messages --compact`
    return { ...(item as SearchAllRecordItem), moreInChat: { count, line } }
  })
}
