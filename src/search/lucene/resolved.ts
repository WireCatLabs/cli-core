import type { DateRange, Occur, Predicate, QueryNode, Span } from "@wirecat/cli-base/query"
import type { AccountKey } from "../../store/store.js"
import type { DayWindow } from "../content-dates.js"
import type { Stemmer } from "../stem.js"

export type ResolvedPredicate = Predicate & {
  /** A prefix the search made of a word typed whole: past the expansions budget it reads as that word instead. */
  widened?: true
  resolution?: {
    chat?: { account: AccountKey; chatId: string }
    sender?: { provider: string; id: string }
    outgoing?: boolean
    date?: DateRange
    /** A bounded `date:` as local days, for a document's own dated lines; none when open or too long. */
    days?: DayWindow
    source?: string
    /**
     * Where else a bare word may be found for a message that holds another query word in its own text: its chat's
     * title, its sender's name (by store pk), or its local date ([from, to) epoch ms).
     */
    context?: { chats: number[]; senders: number[]; dates: [number, number][] }
  }
}
export type ResolvedNode =
  | ResolvedPredicate
  | { kind: "boolean"; clauses: { occur: Occur; node: ResolvedNode }[]; span: Span }
export interface QueryExecution {
  root: ResolvedNode
  accounts: AccountKey[]
  chat?: { account: AccountKey; chatId: string }
  senders?: { provider: string; id: string }[]
  limit: number
  /** At most this many hits from one chat, so a large chat cannot fill the page; counts and groups ignore it. */
  perChat?: number
  newest?: boolean
  signal?: AbortSignal
  timeLimitMs?: number
  /** What the search already spent before this query, out of the same time limit. */
  spentMs?: number
  /** Internal conversation eligibility, applied before lexical ranking. */
  conversationIds?: string[]
  conversationSince?: number
  /** Only these messages, by account, chat and message id. */
  only?: (AccountKey & { chatId: string; id: string })[]
  /** The store's stemmer, set when a leaf is stemmed: queries stem with the choices that built the index. */
  stemmer?: Stemmer
  /** Stemmed leaves match their words only, because the stems are not ready to search. */
  unstemmed?: boolean
  /** `mail` searches the mail tables; the default is messages. */
  corpus?: "messages" | "mail"
  /**
   * Only the newest this many rows of the corpus, by id: what a 1–2 letter quick search reads, so a word start that
   * begins a fifth of all words stays as quick on a million messages as on a thousand.
   */
  newestRows?: number
  /** Rank each chat's hits by how rare the query words they hold are (`wordRarity`); today's order picks the chats. */
  rareWordsFirst?: boolean
  /**
   * Rank a stemmed search by its stems' bm25 alone. Otherwise a hit holding any word as typed goes first: right for a
   * few words, but for any of a sentence's words it put every message with one common word above the rare ones'
   * other forms (on real questions: the answer in the first 100 for 31 of 65 with it, 40 without).
   */
  stemsOnly?: boolean
}
/** A leaf that reads the word index: every `text` and `exact` leaf, stemmed or not. */
export const hasText = (node: QueryNode): boolean =>
  node.kind === "predicate"
    ? node.field === "text" || node.field === "exact"
    : node.clauses.some(({ node }) => hasText(node))
/** A leaf that reads the stems: `text` terms and phrases. Patterns never stem. */
export const isStemmed = (node: Predicate): boolean =>
  node.field === "text" && (node.operator === "term" || node.operator === "phrase") && node.value !== ""
export const hasStems = (node: QueryNode): boolean =>
  node.kind === "predicate" ? isStemmed(node) : node.clauses.some(({ node }) => hasStems(node))
