import { normalize } from "../store/normalize.js"
import type { LaterIndex, LaterRow } from "../store/store.js"
import { FAIR_BLOCK } from "./search-all-rank.js"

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

/**
 * Only the first hits get later records that share rare terms: an agent answers from the top of the page, and each
 * costs a words lookup. The rest of page 1 still gets the newer record of its own conversation, so a correction stays
 * beside what it corrects when the fair page puts that low: a chat message at line 10 lost the next message that
 * held the billed amount (cli-core #3779).
 */
export const LATER_HITS = 5
export const LATER_ITEMS = 2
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

/**
 * The later records of one hit, oldest first: at most one next message in its chat, and records sharing
 * two rare terms with it, or one held by at most two records. One words lookup and one chat lookup at most;
 * `ownOnly` skips the words lookup and keeps the hit's own conversation.
 */
const laterOf = async (
  index: LaterIndex,
  anchor: LaterRow,
  docs: ReadonlyMap<string, number>,
  { skip, now, ownOnly }: { skip: ReadonlySet<string>; now: number; ownOnly: boolean },
): Promise<LaterItem[]> => {
  const rare = new Map(
    [...(ownOnly ? [] : laterTerms(anchor.text))]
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
    anchor.chat === undefined ? [] : await index.nextInChat({ chat: anchor.chat, ...window, limit: skip.size + 1 })
  const related = (row: LaterRow) => {
    const shared = [...laterTerms(row.text)].filter((term) => rare.has(term))
    return shared.length >= 2 || shared.some((term) => (rare.get(term) ?? 0) <= RAREST_DOCS)
  }
  const next = inChat.find((row) => !skip.has(row.ref))
  const rows = new Map(byWords.filter((row) => !skip.has(row.ref) && related(row)).map((row) => [row.ref, row]))
  if (next) rows.set(next.ref, next)
  const same = await newestOfSame(index, anchor, now)
  const kept = [...rows.values()].sort((a, b) => a.at - b.at)
  const picked =
    same && !skip.has(same.ref)
      ? [same, ...kept.filter(({ ref }) => ref !== same.ref).slice(0, LATER_ITEMS - 1)]
      : kept.slice(0, LATER_ITEMS)
  return picked
    .sort((a, b) => a.at - b.at)
    .map((row) => ({
      ref: row.ref,
      kind: row.kind === "document" ? "document" : "message",
      timestamp: new Date(row.at).toISOString(),
      excerpt: row.text.replace(/\s+/gu, " ").trim().slice(0, EXCERPT_CHARS),
    }))
}

/**
 * The page with `later` on each of its first ten hits that has any (a meeting has none); the rest unchanged. Ten is
 * the first block of the fair order, the page an agent reads; a page of `--limit 200` costs no more lookups.
 */
export const withLater = async <T extends { ref: string; kind: string }>(
  index: LaterIndex,
  items: readonly T[],
  now: number,
): Promise<(T & { later?: LaterItem[] })[]> => {
  const skip = new Set(items.map(({ ref }) => ref))
  const first = new Set(items.slice(0, LATER_HITS).map(({ ref }) => ref))
  const read = items.slice(0, FAIR_BLOCK).filter(({ kind }) => kind !== "meeting")
  const anchors = await index.anchors(read.map(({ ref }) => ref))
  if (!anchors.size) return [...items]
  const terms = [...anchors].filter(([ref]) => first.has(ref)).flatMap(([, row]) => [...laterTerms(row.text)])
  const docs = await index.docs([...new Set(terms)])
  const found = new Map<string, LaterItem[]>()
  for (const [ref, anchor] of anchors)
    found.set(ref, await laterOf(index, anchor, docs, { skip, now, ownOnly: !first.has(ref) }))
  return items.map((item) => {
    const later = found.get(item.ref)
    return later?.length ? { ...item, later } : item
  })
}
