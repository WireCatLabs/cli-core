import { normalize } from "../store/normalize.js"
import type { LaterIndex, LaterRow } from "../store/store.js"

/**
 * A record written after a hit that may correct it: the next message in its chat, the last mail of its thread, the
 * newest document under its title, or one sharing its rare terms.
 */
export interface LaterItem {
  ref: string
  /** A mail is a `message` here, as its `msg:` ref says: the hit's output schema names these two kinds. */
  kind: "message" | "document"
  timestamp: string
  excerpt: string
}

/** Only the first hits get later records: an agent answers from the top of the page. */
export const LATER_HITS = 5
export const LATER_ITEMS = 2
/**
 * Hits past the first `LATER_HITS`, down to this rank, get one record: what answers them in their chat. A question at
 * rank 12 of a page showed no later line, and the reply 4 messages on that settled it never reached the agent, in 20
 * of 20 sessions (cli-testing performance/agents/skill-variants, "Free replay of the reads").
 */
export const ANSWER_HITS = 30
/** Messages read after a hit in its chat to find its replies and the rest of its exchange. */
const EXCHANGE_READ = 10
/** A message this long after the one before it starts a new exchange. */
const EXCHANGE_GAP_MS = 10 * 60_000
const LATER_DAYS = 30
/** A term in at most this many records names one thing (a place, a booking), not a topic. */
const RARE_DOCS = 3
/** One shared term this rare is enough; a term held by up to `RARE_DOCS` records needs a second one. */
const RAREST_DOCS = 2
/** A long document has hundreds of rare terms; the rarest say the most, and the lookups stay few. */
const MOST_TERMS = 20
/** Records read past the page by the one words lookup of a hit: most sharing one term fail the two-term test. */
const CANDIDATES = 10
/** A long document's words past this many characters are not read: the lookups and their parameters stay bounded. */
const TEXT_CHARS = 4_000
const EXCERPT_CHARS = 200

const STOP = new Set(
  (
    "i the a an sms from to calendar event note dear mr mrs ms reply let sorry urgent sure okay ok brother honey got " +
    "just yes no hi hello see meet take received can what we my your our it this that tonight today tomorrow " +
    "yesterday been has have will with for and created " +
    "january february march april may june july august september october november december " +
    "monday tuesday wednesday thursday friday saturday sunday"
  ).split(" "),
)
const SMALL_NUMBER = /^(?:\d{1,2}|(?:19|20)\d\d)$/u

const tokens = (text: string) => normalize(text).match(/[\p{L}\p{N}]+/gu) ?? []
const kept = (word: string) => !STOP.has(word) && !SMALL_NUMBER.test(word)
const distinctive = (word: string) => word.length > 3 || /\p{N}/u.test(word)

/**
 * The words a record could share with its correction: 4+ letters or with a digit. Word pairs are left out: their
 * rarity is not in the indexes' vocabularies, and a pair holding a rare word adds nothing that word does not.
 */
export const laterTerms = (text: string): Set<string> =>
  new Set(tokens(text.slice(0, TEXT_CHARS)).filter((word) => kept(word) && distinctive(word)))

const DAY_MS = 86_400_000

/** A title this short ("Notes", "Plan") names many unrelated documents, not one thing kept in versions. */
const SAME_TITLE_WORDS = 3

/**
 * The newest record that is the anchor itself, rewritten: the last mail of its thread, or the newest document under
 * its title. A reply or a new version can come months later, so no 30-day window: latest wins. Agents answered from
 * an older record while a newer one on the same matter existed (wcat-3.10.31-failures, 2026-12-05), and `later` read
 * no mail at all.
 */
const newestOfSame = async (index: LaterIndex, anchor: LaterRow, now: number): Promise<LaterRow | undefined> => {
  const window = { after: anchor.at, until: now }
  if (anchor.kind === "mail" && anchor.thread !== undefined)
    return await index.newestOfSame({ thread: anchor.thread, ...window })
  const title = anchor.kind === "document" ? anchor.title?.trim() : undefined
  if (title && tokens(title).length >= SAME_TITLE_WORDS) return await index.newestOfSame({ title, ...window })
  return undefined
}

/** A family or a team: its members answer each other without replying to a message. */
const SMALL_GROUP = 10
/**
 * A supergroup's member count is mostly not stored, so its size is the senders of its last messages up to the hit.
 * 20 is the largest window that still counts memory-r3's trail-running group as small at the hit whose unmarked
 * correction ("Wasn't it 35?") follows it; a big public group has about as many senders as messages.
 */
const SIZE_WINDOW = 20

/**
 * Whether the next message of the hit's chat goes with it. In a private chat or a small group it does. In a big group
 * or a channel the next message is mostly someone else's post (an advert under a job post), so only a reply to the hit,
 * its sender going on, or the owner's message stays: every answer the benchmarks found only in a later line passed it
 * (cli-testing performance/memory/stale-facts/later-gate). A row the store gave no such facts stays.
 */
const goesWith = async (
  index: LaterIndex,
  anchor: LaterRow,
  next: LaterRow,
  sizes: Map<number, Promise<number>>,
): Promise<boolean> => {
  const hit = anchor.said
  const said = next.said
  if (!hit || !said) return true
  if (said.own || said.replyTo === hit.message || (said.sender !== undefined && said.sender === hit.sender)) return true
  if (said.chat === "private") return true
  if (said.chat !== "group" || anchor.chat === undefined) return false
  if (said.members !== undefined) return said.members <= SMALL_GROUP
  const size = sizes.get(anchor.chat) ?? index.senders({ chat: anchor.chat, until: anchor.at, limit: SIZE_WINDOW })
  sizes.set(anchor.chat, size)
  return (await size) <= SMALL_GROUP
}

/**
 * What answers a hit in its chat, in order: its direct replies, then the messages that follow it while each comes
 * within `EXCHANGE_GAP_MS` of the one before and goes with the hit. A settling reply often shares no rare word with the
 * question it answers, so the words lookup misses it.
 */
const answersOf = async (
  index: LaterIndex,
  anchor: LaterRow,
  inChat: readonly LaterRow[],
  { skip, sizes }: { skip: ReadonlySet<string>; sizes: Map<number, Promise<number>> },
): Promise<LaterRow[]> => {
  const message = anchor.said?.message
  const replies = message === undefined ? [] : inChat.filter((row) => row.said?.replyTo === message)
  const exchange: LaterRow[] = []
  let at = anchor.at
  // In a busy group the exchange ends at the first message that does not go with the hit: the rest is other talk.
  for (const row of inChat) {
    if (row.at - at > EXCHANGE_GAP_MS || !(await goesWith(index, anchor, row, sizes))) break
    at = row.at
    exchange.push(row)
  }
  return [
    ...new Map([...replies, ...exchange].filter((row) => !skip.has(row.ref)).map((row) => [row.ref, row])).values(),
  ]
}

const itemOf = (row: LaterRow): LaterItem => ({
  ref: row.ref,
  kind: row.kind === "document" ? "document" : "message",
  timestamp: new Date(row.at).toISOString(),
  excerpt: row.text.replace(/\s+/gu, " ").trim().slice(0, EXCERPT_CHARS),
})

/** The one record a hit past the first `LATER_HITS` gets: its first answer in its chat, if any. */
const answerOf = async (
  index: LaterIndex,
  anchor: LaterRow,
  { skip, now, sizes }: { skip: ReadonlySet<string>; now: number; sizes: Map<number, Promise<number>> },
): Promise<LaterItem[]> => {
  if (anchor.chat === undefined) return []
  const until = Math.min(anchor.at + LATER_DAYS * DAY_MS, now)
  const inChat = await index.nextInChat({ chat: anchor.chat, after: anchor.at, until, limit: EXCHANGE_READ })
  return (await answersOf(index, anchor, inChat, { skip, sizes })).slice(0, 1).map(itemOf)
}

/**
 * The later records of one hit, oldest first: what answers it in its chat first (its replies, the rest of its
 * exchange), else at most one next message in its chat that goes with it; then records sharing two rare terms with
 * it, or one held by at most two records. One words lookup and one chat lookup at most, and one size lookup per group
 * of the page.
 */
const laterOf = async (
  index: LaterIndex,
  anchor: LaterRow,
  docs: ReadonlyMap<string, number>,
  { skip, now, sizes }: { skip: ReadonlySet<string>; now: number; sizes: Map<number, Promise<number>> },
): Promise<LaterItem[]> => {
  const rare = new Map(
    [...laterTerms(anchor.text)]
      .map((term) => [term, docs.get(term) ?? 0] as const)
      .filter(([, held]) => held <= RARE_DOCS)
      .sort(([a, x], [b, y]) => x - y || a.localeCompare(b))
      .slice(0, MOST_TERMS),
  )
  const window = { after: anchor.at, until: Math.min(anchor.at + LATER_DAYS * DAY_MS, now) }
  const byWords = rare.size
    ? await index.newer({ terms: [...rare.keys()], ...window, limit: skip.size + CANDIDATES })
    : []
  const inChat =
    anchor.chat === undefined
      ? []
      : await index.nextInChat({ chat: anchor.chat, ...window, limit: skip.size + EXCHANGE_READ })
  const related = (row: LaterRow) => {
    const shared = [...laterTerms(row.text)].filter((term) => rare.has(term))
    return shared.length >= 2 || shared.some((term) => (rare.get(term) ?? 0) <= RAREST_DOCS)
  }
  const answers = await answersOf(index, anchor, inChat, { skip, sizes })
  const next = inChat.find((row) => !skip.has(row.ref))
  const rows = new Map(byWords.filter((row) => !skip.has(row.ref) && related(row)).map((row) => [row.ref, row]))
  if (!answers.length && next && (await goesWith(index, anchor, next, sizes))) rows.set(next.ref, next)
  const same = await newestOfSame(index, anchor, now)
  const kept = [
    ...answers,
    ...[...rows.values()].filter(({ ref }) => !answers.some((one) => one.ref === ref)).sort((a, b) => a.at - b.at),
  ]
  const picked =
    same && !skip.has(same.ref)
      ? [same, ...kept.filter(({ ref }) => ref !== same.ref).slice(0, LATER_ITEMS - 1)]
      : kept.slice(0, LATER_ITEMS)
  return picked.sort((a, b) => a.at - b.at).map(itemOf)
}

/** The page with `later` on each of its first hits that has any; the rest unchanged. */
export const withLater = async <T extends { ref: string; kind: string }>(
  index: LaterIndex,
  items: readonly T[],
  now: number,
): Promise<(T & { later?: LaterItem[] })[]> => {
  const skip = new Set(items.map(({ ref }) => ref))
  const read = items.slice(0, ANSWER_HITS).filter(({ kind }) => kind !== "meeting")
  const first = new Set(items.slice(0, LATER_HITS).map(({ ref }) => ref))
  const anchors = await index.anchors(read.map(({ ref }) => ref))
  if (!anchors.size) return [...items]
  const headTerms = [...anchors.values()]
    .filter(({ ref }) => first.has(ref))
    .flatMap((row) => [...laterTerms(row.text)])
  const docs = await index.docs([...new Set(headTerms)])
  const found = new Map<string, LaterItem[]>()
  // A group's size is read once, at its best-ranked hit: hits are taken in page order.
  const sizes = new Map<number, Promise<number>>()
  const shown = new Set(skip)
  for (const { ref } of read) {
    const anchor = anchors.get(ref)
    if (!anchor) continue
    if (first.has(ref)) {
      const later = await laterOf(index, anchor, docs, { skip, now, sizes })
      for (const one of later) shown.add(one.ref)
      found.set(ref, later)
      continue
    }
    // Past the head a record shows once on the page: a busy chat's hits would otherwise repeat the same reply.
    const answer = await answerOf(index, anchor, { skip: shown, now, sizes })
    for (const one of answer) shown.add(one.ref)
    found.set(ref, answer)
  }
  return items.map((item) => {
    const later = found.get(item.ref)
    return later?.length ? { ...item, later } : item
  })
}
