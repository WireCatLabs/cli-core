import { CliError } from "@wirecat/cli-base"
import { normalize } from "../normalize.js"
import type { StoreContext } from "./open.js"
import { trigramPart } from "./trigram-match.js"

interface TitleIndex {
  table: string
  of: string
  columns: string[]
  at: string
  live: string
}

/** The trigram index over each kind's title or name (store version 81), as `chats_fts` is over chat titles. */
export const TITLE_INDEXES = {
  document: {
    table: "document_titles_fts",
    of: "documents",
    columns: ["title", "file_name"],
    at: "coalesce(b.external_updated_at, b.updated_at)",
    live: "b.deleted_at IS NULL",
  },
  note: { table: "note_titles_fts", of: "notes", columns: ["title"], at: "b.updated_at", live: "b.deleted_at IS NULL" },
  email: {
    table: "email_subjects_fts",
    of: "emails",
    columns: ["subject"],
    at: "coalesce(b.sent_at, b.received_at, b.created_at)",
    live: "b.deleted_at IS NULL",
  },
  event: {
    table: "event_titles_fts",
    of: "events",
    columns: ["title"],
    at: "b.starts_at",
    live: "b.deleted_at IS NULL",
  },
  meeting: {
    table: "meeting_titles_fts",
    of: "meetings",
    columns: ["title"],
    at: "b.started_at",
    live: "b.deleted_at IS NULL",
  },
  attachment: {
    table: "attachment_names_fts",
    of: "attachments",
    columns: ["name", "title"],
    at: "b.created_at",
    live: "1",
  },
  file: { table: "file_names_fts", of: "files", columns: ["name"], at: "b.updated_at", live: "b.deleted_at IS NULL" },
  task: { table: "task_titles_fts", of: "tasks", columns: ["title"], at: "b.updated_at", live: "b.deleted_at IS NULL" },
  tracker_item: {
    table: "tracker_item_titles_fts",
    of: "tracker_items",
    columns: ["title"],
    at: "coalesce(b.source_updated_at, b.synced_at)",
    live: "b.deleted_at IS NULL AND b.out_of_scope_at IS NULL AND b.kind = 'issue'",
  },
  person: { table: "person_names_fts", of: "persons", columns: ["name"], at: "b.updated_at", live: "1" },
} as const satisfies Record<string, TitleIndex>

export type TitleKind = keyof typeof TITLE_INDEXES

export const TITLE_INDEX_TABLES: string[] = Object.values(TITLE_INDEXES).map(({ table }) => table)

/** A trigram index answers a shorter piece with nothing. */
export const TITLE_PIECE_LETTERS = 3

/** How many hits one kind gives the title lane: a broad piece (`ice`) is in thousands of mail subjects. */
export const TITLE_CAP = 50

/** How many matching rows are read, newest first, before the tiers sort them. */
const READ_CAP = 1000

/** Title equals the words, holds them as a phrase, each as a whole word, as a word's start, or only inside a word. */
export const TITLE_TIERS = ["equal", "phrase", "word", "start", "inside"] as const

/** The tiers a word index finds as well; the others are the title lane's own. */
export const WHOLE_WORD_TIERS: readonly TitleTier[] = ["equal", "phrase", "word"]
export type TitleTier = (typeof TITLE_TIERS)[number]

export interface TitleHit {
  id: number
  tier: TitleTier
}

/**
 * The query's pieces as typed, lowercased: a trigram index keeps the text as written, so the normalized form (which
 * folds й into и) would miss it. Pieces under 3 letters are left out; none left means no title lane.
 */
export const titlePieces = (words: string): string[] =>
  words
    .normalize("NFC")
    .toLowerCase()
    .split(/[\s"]+/u)
    .filter((piece) => [...piece].length >= TITLE_PIECE_LETTERS)

const tierOf = (titles: (string | null)[], pieces: string[]): TitleTier => {
  const wanted = normalize(pieces.join(" "))
  const folded = titles.flatMap((title) => (title ? [normalize(title)] : []))
  if (folded.some((title) => title === wanted)) return "equal"
  const parts = pieces.map(normalize)
  const holds = (test: (words: string[], part: string) => boolean) =>
    folded.some((title) => {
      const words = title.split(/[^\p{L}\p{N}]+/u)
      return parts.every((part) => test(words, part))
    })
  if (folded.some((title) => ` ${title.split(/[^\p{L}\p{N}]+/u).join(" ")} `.includes(` ${parts.join(" ")} `)))
    return "phrase"
  if (holds((words, part) => words.includes(part))) return "word"
  if (holds((words, part) => words.some((word) => word.startsWith(part)))) return "start"
  return "inside"
}

/**
 * For names read into memory (a deal's title, company and contacts): whether every clause (any one with `anyWord`)
 * is one word held as a 3+ letter piece inside a word of a part other than `activity`, and the parts that held one.
 */
export const piecesInside = <P extends string>(
  clauses: { literal: string }[][],
  parts: { part: P; words: { literal: string }[] }[],
  anyWord: boolean,
): { score: number; parts: Set<P> } | undefined => {
  const held = new Set<P>()
  const holds = ({ literal: piece }: { literal: string }) => {
    if ([...piece].length < TITLE_PIECE_LETTERS) return false
    const where = parts.filter(
      ({ part, words }) =>
        part !== "activity" && part !== "field" && words.some(({ literal }) => literal.includes(piece)),
    )
    for (const { part } of where) held.add(part)
    return where.length > 0
  }
  // A phrase holds its words in order, which a piece inside a word cannot show.
  const score = clauses.filter((clause) => clause.length === 1 && clause.every(holds)).length
  return (anyWord ? score > 0 : score === clauses.length) ? { score, parts: held } : undefined
}

export interface TitleTrigrams {
  /**
   * The ids of `kind` whose title holds every 3+ letter piece of `words` anywhere, in any letter case, ё and е
   * either way: equal titles first, then whole words, word starts and pieces inside a word, newest first in each,
   * at most `cap`. Live rows only; the caller applies its own scope.
   */
  holding(kind: TitleKind, words: string, options?: TitleScope): Promise<TitleHit[]>
}

export interface TitleScope {
  cap?: number
  /**
   * Meetings and persons of this meeting account only, applied before the newest matches are cut: a broad piece
   * matched in other accounts' titles would otherwise leave this account's older ones out.
   */
  accountId?: number
  /** Events of these stored accounts only, cut the same way. */
  accountIds?: string[]
}

/** A person is in a meeting account when they joined one of its meetings. */
const IN_ACCOUNT: Partial<Record<TitleKind, string>> = {
  meeting: "b.account_id = ?",
  person:
    "EXISTS (SELECT 1 FROM identity_links l JOIN meeting_participants p ON p.identity_id = l.identity_id " +
    "JOIN meetings m ON m.id = p.meeting_id WHERE l.person_id = b.id AND m.account_id = ? AND m.deleted_at IS NULL)",
}

/** A document is also found by the name of a file it is kept in (a Drive file's name, a path's last part). */
const BY_FILE_NAME =
  "SELECT d.id, d.title, d.file_name, f.name AS file, coalesce(d.external_updated_at, d.updated_at) AS at " +
  "FROM file_names_fts x JOIN files f ON f.id = x.rowid JOIN documents d ON d.id = f.document_id " +
  "WHERE file_names_fts MATCH ? AND f.deleted_at IS NULL AND d.deleted_at IS NULL"

export const titleTrigramsOver = ({ database }: StoreContext): TitleTrigrams => ({
  holding: async (kind, words, { cap = TITLE_CAP, accountId, accountIds } = {}) => {
    const pieces = titlePieces(words)
    if (!pieces.length || cap <= 0) return []
    const index: TitleIndex = TITLE_INDEXES[kind]
    const inAccount = accountId === undefined ? undefined : IN_ACCOUNT[kind]
    if (accountId !== undefined && inAccount === undefined)
      throw new CliError("validation_error", `${kind} titles have no meeting account to scope them by`)
    if (accountIds !== undefined && kind !== "event")
      throw new CliError("validation_error", `${kind} titles have no calendar accounts to scope them by`)
    // Any copy in the accounts: the caller's search keeps those whose copy there is searchable.
    const inCalendars = accountIds?.length
      ? "EXISTS (SELECT 1 FROM calendar_entries ce JOIN calendars c ON c.id = ce.calendar_id WHERE ce.event_id = b.id " +
        "AND c.account_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?)))"
      : undefined
    const scoped = [
      ...(accountId === undefined ? [] : [accountId]),
      ...(inCalendars ? [JSON.stringify(accountIds)] : []),
    ]
    const columns = kind === "document" ? [...index.columns, "file"] : index.columns
    const own =
      `SELECT b.id, ${index.columns.map((column) => `b.${column}`).join(", ")}${kind === "document" ? ", NULL AS file" : ""}, ` +
      `${index.at} AS at FROM ${index.table} f JOIN ${index.of} b ON b.id = f.rowid ` +
      `WHERE ${index.table} MATCH ? AND ${index.live}${inAccount ? ` AND ${inAccount}` : ""}${inCalendars ? ` AND ${inCalendars}` : ""}`
    const match = pieces.map(trigramPart).join(" AND ")
    const rows = database
      .prepare(
        `${kind === "document" ? `${own} UNION ALL ${BY_FILE_NAME}` : own} ORDER BY at DESC, id DESC LIMIT ${Math.max(READ_CAP, cap)}`,
      )
      .all(...(kind === "document" ? [match, match] : [match, ...scoped]))
    const best = new Map<number, TitleTier>()
    for (const row of rows) {
      const tier = tierOf(
        columns.map((column) => (row[column] == null ? null : String(row[column]))),
        pieces,
      )
      const held = best.get(Number(row.id))
      if (held === undefined || TITLE_TIERS.indexOf(tier) < TITLE_TIERS.indexOf(held)) best.set(Number(row.id), tier)
    }
    return [...best]
      .map(([id, tier]) => ({ id, tier }))
      .sort((a, b) => TITLE_TIERS.indexOf(a.tier) - TITLE_TIERS.indexOf(b.tier))
      .slice(0, cap)
  },
})
