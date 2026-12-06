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

/** Only the first hits get later records: an agent answers from the top of the page. */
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
 * two rare terms with it, or one held by at most two records. One words lookup and one chat lookup at most.
 */
const laterOf = async (
  index: LaterIndex,
  anchor: LaterRow,
  docs: ReadonlyMap<string, number>,
  { skip, now, ownOnly = false }: { skip: ReadonlySet<string>; now: number; ownOnly?: boolean },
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
 * The page with `later` on each of its first hits that has any, and on one more hit of page 1: the first past them
 * with a newer record of its own chat, thread or title, that record only. The fair order can put a message at line 10
 * and its correction off the page (cli-core #3779); one line keeps it, while `later` on every hit of page 1 doubled
 * the later lines and agents doubted what they had read (#3794).
 */
export const withLater = async <T extends { ref: string; kind: string }>(
  index: LaterIndex,
  items: readonly T[],
  now: number,
): Promise<(T & { later?: LaterItem[] })[]> => {
  const skip = new Set(items.map(({ ref }) => ref))
  const notMeeting = ({ kind }: T) => kind !== "meeting"
  const first = items.slice(0, LATER_HITS).filter(notMeeting)
  const rest = items.slice(LATER_HITS, FAIR_BLOCK).filter(notMeeting)
  const anchors = await index.anchors([...first, ...rest].map(({ ref }) => ref))
  if (!anchors.size) return [...items]
  const firstAnchors = first.flatMap(({ ref }) => anchors.get(ref) ?? [])
  const docs = await index.docs([...new Set(firstAnchors.flatMap((row) => [...laterTerms(row.text)]))])
  const found = new Map<string, LaterItem[]>()
  for (const anchor of firstAnchors) found.set(anchor.ref, await laterOf(index, anchor, docs, { skip, now }))
  for (const { ref } of rest) {
    const anchor = anchors.get(ref)
    const own = anchor ? await laterOf(index, anchor, docs, { skip, now, ownOnly: true }) : []
    if (!own.length) continue
    found.set(ref, own.slice(-1))
    break
  }
  return items.map((item) => {
    const later = found.get(item.ref)
    return later?.length ? { ...item, later } : item
  })
}
