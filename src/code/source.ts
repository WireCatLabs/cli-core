import type {
  CodeFile,
  CodePart,
  CodePartRecords,
  CodeRecords,
  CodeRevision,
  CodeStream,
  CodeVcs,
} from "../domain/code.js"
import type { TrackerChanges, TrackerIdPage, TrackerPage } from "../tracker/source.js"

/** The repository a call reads; `null` for the account itself, which `repositories` is read from. */
export interface CodeScope {
  repository: string | null
}

export type CodePage<T> = TrackerPage<T>
export type CodeChanges<T> = TrackerChanges<T>
export type CodeIdPage = TrackerIdPage
/**
 * A page of a list a change or a revision holds. `items` absent: the list was not read (a gap), and what is stored
 * stays; `[]` on the last page: the list is empty now, and what is stored goes.
 */
export type CodeListPage<T> = Omit<CodePage<T>, "items"> & { items?: T[] }

/** What the sign-in could not read: a stream or one part of a change that answered 403. */
export interface CodeGap {
  stream: CodeStream
  scope: CodeScope
  part?: CodePart
  message: string
}

/** A list the provider cut at its own cap (GitHub: 3,000 files, 250 commits), so the record says it is not whole. */
export interface CodeTruncation {
  scope: CodeScope
  record: string
  part: CodePart
  cap: number
}

/** What the engine hands every source call; a source that ignores it works as before. */
export interface CodeCallContext {
  /** Takes one request from the run's budget for each request beyond the first; throws once it is spent. */
  spend(): void
  /** A gap leaves the field the read would have filled absent, never `[]`: an absent list keeps what is stored. */
  gap(gap: CodeGap): void
  truncated(truncation: CodeTruncation): void
}

export interface CodeSourceTraits {
  streams: readonly CodeStream[]
  vcs: CodeVcs
  /** The provider's id pages hold still while rows are deleted (keyset or cursor paging, not offsets). */
  stablePaging?: boolean
  /** Parents form a graph the commit-graph queries may walk; false for a source without one (Perforce). */
  graph: boolean
  /**
   * Which revisions get their file lists read through `files`: every one (the default), or only those no stored
   * change lists or merged as. A host that charges a request per revision (GitHub) and gives a change's files with
   * the change says `outside-changes`: the change's files already say what its revisions touched.
   */
  revisionFiles?: "all" | "outside-changes"
}

/**
 * One code host account, as an adapter reads it (docs/dev/CODE.md, The port). Records carry the domain's fields only:
 * an adapter drops `patch`, `diff_hunk` and contents before answering (`withoutForbiddenCodeFields`).
 */
export interface CodeSource {
  /** The registry name: `github`. */
  readonly provider: string
  readonly traits: CodeSourceTraits
  /**
   * The repositories the account reads now; `{ repository: null }` alone for `repositories`. Called outside the run's
   * budget, so it answers from what the CLI keeps (the repositories the owner added), with no request.
   */
  scopes(stream: CodeStream, context?: CodeCallContext): Promise<CodeScope[]>
  /**
   * What changed since `cursor`, a page at a time, as `TrackerSource.changes`: every stream but `revisions`. A source
   * without a change feed reads by modified time less an overlap and gives back, as the last page's cursor, the time
   * the round's first page was read. The repository's own read is the only one that answers it gone.
   */
  changes<S extends CodeStream>(
    stream: S,
    scope: CodeScope,
    cursor: string | null,
    page?: string,
    context?: CodeCallContext,
  ): Promise<CodeChanges<CodeRecords[S]>>
  /**
   * Revisions reachable from `from` (a head or a parent) committed at or after `since`, newest first, a page at a
   * time, with their parents and no files. Revisions have no time cursor: a branch merged late lands below one.
   */
  walk(
    scope: CodeScope,
    from: string,
    since: number,
    page?: string,
    context?: CodeCallContext,
  ): Promise<CodePage<CodeRevision>>
  /** One revision's files, without contents. */
  files(scope: CodeScope, revision: string, page?: string, context?: CodeCallContext): Promise<CodePage<CodeFile>>
  /** One part of one change, read in full, a page at a time. */
  part<P extends CodePart>(
    scope: CodeScope,
    change: string,
    part: P,
    page?: string,
    context?: CodeCallContext,
  ): Promise<CodeListPage<CodePartRecords[P]>>
  /** Every id the stream holds in the scope, a page at a time: how deletions are found. */
  ids(stream: CodeStream, scope: CodeScope, page?: string, context?: CodeCallContext): Promise<CodeIdPage>
  /**
   * One row by id, to confirm a deletion the id pass suspects. `false` only when the repository reads and the row is
   * gone; a repository the sign-in cannot read throws or calls `gap`, since `false` marks the row deleted.
   */
  exists?(stream: CodeStream, scope: CodeScope, id: string, context?: CodeCallContext): Promise<boolean>
  /** The sign-in's own user id. */
  self?(context?: CodeCallContext): Promise<string>
}
