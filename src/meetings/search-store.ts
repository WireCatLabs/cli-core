import type { QueryAst } from "@wirecat/cli-base/query"
import type { SearchHit } from "./store.js"

export interface MeetingSearchOptions {
  accountId: number
  meetingId?: number
  /** Observed participant identity; filters meetings, not who spoke a hit. */
  participantIdentityId?: number
  /** Only explicit identity-to-person links are followed. */
  personId?: number
  /** Confirmed, unanchored meeting membership in a live owner project. */
  projectId?: number
  /** An explicit meeting label (tag or topic). */
  tagId?: number
  /** A stored calendar event the meeting is linked to. */
  eventId?: number
  meetingSeriesId?: number
  since?: number
  until?: number
  limit?: number
  /** Opaque continuation, bound by the adapter to the account, query and filters. */
  after?: string
  maxReadBytes?: number
  /**
   * Also the meetings whose title or a participant's linked person name holds a plain query's 3+ letter pieces, as
   * `title` hits after every passage. `search all` finds titles in its own lane, so it leaves this off.
   */
  titles?: boolean
  signal?: AbortSignal
  /** Typing as you go: the words as typed and the words they begin, never widened by the vocabulary or a typo fix. */
  quick?: boolean
}

export interface MeetingSearchPage {
  /** Each with its `ref`: the cue of a transcript passage, else the meeting. */
  items: (SearchHit & { ref: string })[]
  hasMore: boolean
  nextCursor: string | null
  coverage: {
    archiveCompleteness: "unknown"
    currentRevisions: true
    indexing: "ready" | "pending"
    indexCompleteness: "unknown"
  }
}

/** Optional bounded read capability; paging reaches inside a single large transcript. */
export interface MeetingSearchStore {
  /** A string is what a person typed, parsed as a query; text that must not become syntax comes as `meetingWordsQuery`. */
  searchHits(query: string | QueryAst, options: MeetingSearchOptions): Promise<MeetingSearchPage>
}

export interface MeetingSearchIndexInput {
  accountId: number
  limit?: number
  maxReadBytes?: number
  signal?: AbortSignal
}

export interface MeetingSearchIndexReceipt {
  indexed: number
  remaining: number
}

/** Explicit bounded index maintenance, independent of read-only hit paging. */
export interface MeetingSearchIndexStore {
  indexSearch(input: MeetingSearchIndexInput): Promise<MeetingSearchIndexReceipt>
}

export interface MeetingHitSearchRequest extends MeetingSearchOptions {
  /** Exact canonical name, project key or explicit alias; never a fuzzy match. */
  project?: string
  tag?: string
  topic?: string
}

/** Each batch commits on its own, so a search or sync cut short by its deadline keeps the progress it made. */
export const refreshMeetingIndex = async (
  meetings: MeetingSearchIndexStore,
  accountId: number,
  signal?: AbortSignal,
): Promise<void> => {
  let before = Number.POSITIVE_INFINITY
  for (;;) {
    signal?.throwIfAborted()
    const { indexed, remaining } = await meetings.indexSearch({
      accountId,
      limit: 1000,
      maxReadBytes: 64 * 1024 ** 2,
      signal,
    })
    if (remaining === 0 || indexed === 0 || remaining >= before) return
    before = remaining
  }
}
