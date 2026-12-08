import type { Vocabulary } from "../../search/correct.js"
import { trigrams } from "../../search/trigrams.js"
import type { CacheDatabase } from "../driver.js"
import { normalize } from "../normalize.js"
import type { StoredHit } from "../types.js"
import type { StoreContext } from "./open.js"
import { writeBatch } from "./transaction.js"

/** A hit with its relevance — bm25 turned round so higher is better; `null` from steps that do not rank. */
/** `exact: false`: a stemmed search found it only through another form of the words. */
export type ScoredHit = StoredHit & {
  score: number | null
  exact?: boolean
  /** Where the words were: the message's text, a voice note's transcript, a file's name or a file's text. */
  matchedIn?: MatchPlace
  /** The text of that place, for the excerpt; never part of an answer. */
  matchedText?: string
  /** `corrected`: found only through a spelling speech recognition garbled, in a voice note's transcript. */
  match?: "words" | "beginnings" | "corrected"
  corrections?: { from: string; to: string[] }[]
}
export type MatchPlace = "text" | "transcript" | "filename" | "file"

/** The words tables of one source; a search over several (notes and documents) knows a word any of them holds. */
export type WordTables = readonly string[]

export const MESSAGE_WORDS: WordTables = ["message_words"]

/** Which words tables each source's search reads, for its typo vocabulary. */
export const SOURCE_WORDS = {
  messages: MESSAGE_WORDS,
  mail: ["email_words"],
  notes: ["note_words", "document_words"],
  events: ["event_words"],
  meetings: ["meeting_words"],
  memories: ["memory_words"],
  tasks: ["task_words"],
  tracker: ["tracker_item_words"],
  code: ["code_change_words", "code_review_words", "code_comment_words", "code_release_words"],
  posts: ["content_post_words"],
  crmFiles: ["crm_file_words"],
  transcripts: ["transcript_words"],
} as const satisfies Record<string, WordTables>

// `col`, so the scope tokens beside the text are never words.
const vocabulary = (table: string) => `SELECT term, doc FROM ${table}_vocab WHERE col = 'normalized_text'`

/**
 * The words the index knows, of those given: a whole word, or the beginning of one — otherwise
 * `квартир` would be "corrected" to `квартира` and lose `квартиру` (plan S4).
 */
export const knownTerms = (
  { database }: Pick<StoreContext, "database">,
  terms: string[],
  tables: WordTables = MESSAGE_WORDS,
): Set<string> => {
  const lookups = tables.map((table) => database.prepare(`${vocabulary(table)} AND term >= ? AND term <= ? LIMIT 1`))
  return new Set(
    terms.filter((term) => {
      const word = normalize(term)
      return lookups.some((lookup) => lookup.get(word, `${word}\u{10FFFF}`) !== undefined)
    }),
  )
}

const MOST_CANDIDATES = 200
/** The trigrams hold every source's words; this many are read to find the best `MOST_CANDIDATES` one source holds. */
const SCANNED_CANDIDATES = 2000

/**
 * Words sharing trigrams with `term`, between the lengths given, most shared first — and only those
 * these tables still hold, so a word whose rows were all deleted, or only another source holds, never comes back
 * (plan S7).
 */
export const termCandidates = (
  { database }: Pick<StoreContext, "database">,
  pieces: string[],
  { shortest, longest }: { shortest: number; longest: number },
  tables: WordTables = MESSAGE_WORDS,
  near: (term: string) => boolean = () => true,
): { term: string; docs: number }[] => {
  if (pieces.length === 0) return []
  const candidates = database
    .prepare(
      `SELECT term, count(*) AS shared FROM search_term_trigrams
       WHERE trigram IN (${pieces.map(() => "?").join(", ")}) AND length BETWEEN ? AND ?
       GROUP BY term ORDER BY shared DESC, term LIMIT ${SCANNED_CANDIDATES}`,
    )
    .all(...pieces, shortest, longest)
  const lookups = tables.map((table) => database.prepare(`${vocabulary(table)} AND term = ?`))
  const held: { term: string; docs: number }[] = []
  for (const row of candidates) {
    const term = String(row.term)
    if (!near(term)) continue
    const docs = lookups.reduce((sum, lookup) => sum + Number(lookup.get(term)?.doc ?? 0), 0)
    if (docs > 0) held.push({ term, docs })
    if (held.length === MOST_CANDIDATES) break
  }
  return held
}

/** A source's typo vocabulary, for `correctWords` and `respelled`. */
export const vocabularyOver = (context: Pick<StoreContext, "database">, tables: WordTables): Vocabulary => ({
  knownTerms: async (terms) => knownTerms(context, terms, tables),
  termCandidates: async (pieces, lengths, near) => termCandidates(context, pieces, lengths, tables, near),
})

/** Letters only, as a typed word is; longer words are links and codes, not words anyone types. */
const TYPED_WORD = "length(v.term) BETWEEN 3 AND 24 AND v.term NOT GLOB '*[0-9]*'"
/**
 * Mail holds about 1.8 million distinct tokens on a large store, most of them in one mail each (ids, codes, encoded
 * parts): a word two mails share is worth a vocabulary row, which keeps the trigrams about 40 MB larger, not 600.
 */
const SHARED_BY: Partial<Record<string, number>> = { email_words: 2 }

/**
 * Where a stopped `fillSourceTerms` goes on: one query over a large mail vocabulary can take longer than a whole
 * upkeep slice, so a scan that restarts from the first table each slice never reaches the end.
 */
export interface SourceTermsCursor {
  table: number
  after: string
  finished: boolean
}

export const sourceTermsCursor = (): SourceTermsCursor => ({ table: 0, after: "", finished: false })

/**
 * Adds the words of every other source to the typo trigrams the messages built, so a search there can correct a typo
 * too: in term order, each batch committed, idempotent, so a stopped run or one after `store rebuild` resumes. Only the
 * trigrams: `search_terms` is the messages' own list, and their build resumes from the greatest term it holds.
 */
export const fillSourceTerms = (
  database: CacheDatabase,
  {
    batch = 5000,
    until = () => false,
    onBatch,
    cursor = sourceTermsCursor(),
  }: {
    batch?: number
    until?: () => boolean
    onBatch?: (step: string, done: number) => void
    cursor?: SourceTermsCursor
  } = {},
): number => {
  const trigram = database.prepare(
    "INSERT OR IGNORE INTO search_term_trigrams (trigram, length, term) VALUES (?, ?, ?)",
  )
  let added = 0
  for (const [at, table] of [...new Set(Object.values(SOURCE_WORDS).flat())].entries()) {
    if (at < cursor.table) continue
    if (at > cursor.table) Object.assign(cursor, { table: at, after: "" })
    if (table === "message_words") continue
    if (!database.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(`${table}_vocab`)) continue
    // A word's first trigram is two spaces and its first letter: the key finds a word already there.
    const next = database.prepare(
      `SELECT v.term FROM ${table}_vocab v WHERE v.col = 'normalized_text' AND v.term > ? AND ${TYPED_WORD}
       AND v.doc >= ? AND NOT EXISTS (SELECT 1 FROM search_term_trigrams t
         WHERE t.trigram = '  ' || substr(v.term, 1, 1) AND t.length = length(v.term) AND t.term = v.term)
       ORDER BY v.term LIMIT ?`,
    )
    for (;;) {
      if (until()) return added
      const terms = next.all(cursor.after, SHARED_BY[table] ?? 1, batch).map((row) => String(row.term))
      if (terms.length === 0) break
      writeBatch(database, () => {
        for (const word of terms) for (const piece of trigrams(word)) trigram.run(piece, word.length, word)
      })
      added += terms.length
      cursor.after = terms.at(-1) ?? cursor.after
      onBatch?.("source terms", added)
    }
  }
  cursor.finished = true
  return added
}
