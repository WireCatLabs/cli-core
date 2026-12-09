import { CliError, isCliError } from "@wirecat/cli-base"
import { QUERY_LIMITS as PARSER_LIMITS, type QueryContext, queryError, type Span } from "@wirecat/cli-base/query"

export const QUERY_VERSION = 1
export const QUERY_LIMITS = {
  ...PARSER_LIMITS,
  pattern: 1024,
  states: 10_000,
  expansions: 10_000,
  candidates: 50_000,
  bodyBytes: 8_388_608,
  // Not below a command's deadline, or a busy computer drops a lane the same query finds on an idle one; the deadline
  // ends a slow run and says so. A statement holds the thread the deadline's timer needs, so this still bounds it,
  // and a `search all` lane gets less when the deadline is nearer (`laneTimeLimit`).
  milliseconds: 60_000,
  work: 10_000_000,
} as const
export const SEARCH_QUERY: QueryContext = {
  command: "search",
  guide: "https://github.com/WireCatLabs/cli-core/blob/main/docs/search/query-language.md",
}
/** How message search parses typed text: `"a b"~N` is words at most N apart; notes still refuse `~`. */
export const MESSAGE_PARSING = { ...SEARCH_QUERY, proximity: true }
/** Further apart than this, two words are rarely about one thing, even in a long message. */
export const MOST_WORDS_APART = 50
export function searchError(reason: string, span: Span, alternative?: string): never {
  queryError(reason, span, alternative, SEARCH_QUERY)
}
/** Time to print a search's own time-limit answer before the run's deadline cuts it. */
const ANSWER_MS = 1000
/** A search's time limit: the run's deadline less the time to answer, so the search says it stopped, not the run. */
export const searchTimeLimit = (deadline: { endsAt: number } | undefined, now = Date.now()) =>
  deadline ? Math.max(ANSWER_MS, deadline.endsAt - now - ANSWER_MS) : undefined
/**
 * A `search all` lane's time limit, from when it starts: `milliseconds`, or what the run's deadline leaves to answer
 * when that is shorter. No floor: the lanes run one after another, and a second each past the deadline adds up, so a
 * lane with nothing left is not started.
 */
export const laneTimeLimit = (deadline: { endsAt: number } | undefined, now = Date.now()): number => {
  if (!deadline) return QUERY_LIMITS.milliseconds
  const left = deadline.endsAt - now - ANSWER_MS
  if (left <= 0)
    throw new CliError(
      "timeout",
      "not searched: the command's deadline left no time for it — give a longer --timeout, or fewer sources with --only",
      { reason: "query.time-limit", budget: "time", limit_ms: 0, complete: false },
    )
  return Math.min(QUERY_LIMITS.milliseconds, left)
}
/**
 * The search ran out of time, not the query out of bounds: a valid query over a large store. `timeout`, so a caller
 * does not tell the person to fix what they typed.
 */
export function outOfTime(limitMs: number = QUERY_LIMITS.milliseconds): never {
  throw new CliError(
    "timeout",
    `search stopped at its time limit of ${limitMs / 1000}s — the query is valid; ` +
      "add chat: or date: to search less of the store",
    { reason: "query.time-limit", budget: "time", limit_ms: limitMs, complete: false },
  )
}
/** A search limit that leaves the answer without a part, such as its total, rather than failing it. */
export const isQueryLimit = (error: unknown): boolean =>
  isCliError(error) && (error.details.reason === "query.too-large" || error.details.reason === "query.time-limit")
// SQLite's own size limits on one statement; SQLite 3.54 (Node 24.22) reaches its nesting limit at about 53 words.
const SQLITE_TOO_LARGE =
  /nested too deep|too many terms in compound SELECT|Expression tree is too large|parser stack overflow/
/** The error to throw on: a statement SQLite refused for its size is the search's own query.too-large. */
export const sqliteLimit = (error: unknown): unknown => {
  if (error instanceof Error && SQLITE_TOO_LARGE.test(error.message)) exhausted("nodes")
  return error
}
export function exhausted(budget: string): never {
  throw new CliError("validation_error", `search exceeded its ${budget} budget — narrow the chat or date range`, {
    reason: "query.too-large",
    budget,
    complete: false,
  })
}

/** A pattern checked word by word over more messages than a search may read: what to write instead. */
export function tooWideTerm([term]: string[], budget: string): never {
  if (term === undefined) exhausted(budget)
  const part =
    term
      .replace(/[*?]+/gu, " ")
      .trim()
      .split(/\s+/u)
      .sort((a, b) => b.length - a.length)[0] ?? term
  throw new CliError(
    "validation_error",
    `search exceeded its ${budget} budget: ${term} is checked word by word, and too many messages hold it — ` +
      `write *${part}* (any word holding it, read from the index), more of the word, or add chat: or date:`,
    { reason: "query.too-large", budget, term, complete: false },
  )
}
