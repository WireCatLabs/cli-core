import type { TrackerKind, TrackerRecords } from "../domain/tracker.js"

export interface TrackerSourceTraits {
  /** What this tracker has, in `TRACKER_KINDS` order: one without labels leaves `label` out. */
  kinds: readonly TrackerKind[]
  /**
   * The kinds read one container at a time (`scopes()`): a GitHub repository's issues, labels and milestones. Each such
   * row belongs to one container: a team is its own, a state, label, sprint or issue its `team`'s, a comment its
   * issue's. A container left out of `scopes()` is out of scope, and its rows are never marked deleted by it.
   */
  scoped?: readonly TrackerKind[]
}

export interface TrackerPage<T> {
  items: T[]
  /** More pages in this round, read from `nextCursor`. */
  hasMore: boolean
  nextCursor?: string
  /** Rows of this page the copy has no place for: a comment on something other than an issue. */
  leftOut?: number
  /** On the last page: the cursor the next run reads changes after; `null` when the tracker keeps none. */
  cursor?: string | null
}

/** `reset`: the cursor is dead, and the kind must be listed in full again. */
export type TrackerChanges<T> = TrackerPage<T> | { reset: true }

export interface TrackerIdPage {
  items: string[]
  hasMore: boolean
  nextCursor?: string
}

/** What the last sync could not read, so an answer can name it: a kind the sign-in's scope refused. */
export interface TrackerGap {
  kind: TrackerKind
  message: string
  /** What was refused; for a scoped kind, the container's team id, so a resumed sync keeps the gap with its round. */
  scope?: string
}

/** What the engine hands every source call; a source that ignores it works as before. */
export interface TrackerCallContext {
  /** Takes one request from the run's budget for each request beyond the first; throws once it is spent. */
  spend(): void
  /** Says what the call could not read without failing it. */
  gap(gap: TrackerGap): void
  /** The container a call of a `scoped` kind reads, and only it: a team's `externalId` from `scopes()`. */
  scope?: string
}

/**
 * One tracker account, as an adapter reads it. Archived rows are listed, with `archivedAt`: the copy keeps them marked.
 * A row the tracker deleted outright is found by `ids()`, a list of every id that exists, archived ones too.
 */
export interface TrackerSource {
  /** The registry name: `linear`. */
  readonly provider: string
  readonly traits: TrackerSourceTraits
  /** The sign-in's own user id, which `mine` filters read; absent, the tracker cannot say. */
  self?(context?: TrackerCallContext): Promise<string>
  /**
   * The containers the account reads now, as team ids: the repositories the owner chose. Required with
   * `traits.scoped`; one gone from the list since the last sync is out of scope.
   */
  scopes?(context?: TrackerCallContext): Promise<string[]>
  /**
   * What changed since `cursor`, a page at a time; `cursor: null` lists everything. A tracker without a change feed
   * reads by its own modified time, with an overlap, and gives back as the last page's cursor the time the round's
   * first page was read, never the last one's: a round spread over runs must not skip what changed while it ran.
   * `page` tokens carry that time along.
   */
  changes<K extends TrackerKind>(
    kind: K,
    cursor: string | null,
    page?: string,
    context?: TrackerCallContext,
  ): Promise<TrackerChanges<TrackerRecords[K]>>
  /**
   * The id of a row named by an identifier the tracker resolves but never lists, such as Linear's `P-ENG-124` for a
   * project; `undefined` when the text is not such an identifier, `null` when the tracker has none by it.
   */
  identified?(kind: TrackerKind, reference: string): Promise<string | null | undefined>
  /** Every id the tracker holds of the kind, archived ones too, a page at a time: how deletions are found. */
  ids(kind: TrackerKind, page?: string, context?: TrackerCallContext): Promise<TrackerIdPage>
}
