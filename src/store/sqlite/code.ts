import { CliError } from "@wirecat/cli-base"
import type {
  CodeChange,
  CodeComment,
  CodeFile,
  CodePart,
  CodePartRecords,
  CodeRecords,
  CodeRepository,
  CodeRevision,
  CodeStream,
  CodeVcs,
} from "../../domain/code.js"
import type { CacheDatabase } from "../driver.js"
import type { AccountKey } from "../types.js"
import { accountPk, findAccountPk } from "./accounts.js"
import {
  type CodeDiscussion,
  type CodeReleaseView,
  codeDiscussion,
  codeParentChange,
  codeRelease,
} from "./code-discussion.js"
import { type CodeHit, type CodeSearch, findCode } from "./code-find.js"
import {
  type CodeRoundEnd,
  finishCodeRound,
  queueReviews,
  removeChange,
  saveWalkPage,
  setFloor,
  walkGone,
} from "./code-graph.js"
import {
  activeRepositories,
  type CodeChangeFilter,
  type CodeHistoryReach,
  type CodeListedChange,
  type CodeListedRelease,
  type CodeListedRevision,
  type CodeListFilter,
  type CodeListPage,
  type CodeReleaseFilter,
  type CodeRevisionFilter,
  type CodeWindow,
  listChanges,
  listReleases,
  listRevisions,
  unknownRepository,
} from "./code-lists.js"
import {
  changeByExternalIdSql,
  changeByNumberSql,
  repositoriesByShortNameSql,
  repositoryByNameSql,
  revisionSql,
  revisionsByPrefixSql,
} from "./code-queries.js"
import {
  type CodeQueued,
  type CodeQueueFilter,
  countLive,
  dropCoveredFiles,
  failQueued,
  markGone,
  markListed,
  nextQueued,
  saveGivenParts,
  saveQueuedFiles,
  saveQueuedPart,
  sweepUnlisted,
  unlistedIds,
} from "./code-queue.js"
import { type CodeTask, dropQueued, queueTask, repositoryRowOf } from "./code-rows.js"
import { saveCodeRecords } from "./code-save.js"
import type { StoreContext } from "./open.js"
import { lastCodeIdentity, ownCodeActors } from "./source-people.js"
import { syncStateOf, writeState } from "./sync.js"
import { read, write } from "./transaction.js"

export type {
  CodeChangeFilter,
  CodeDiscussion,
  CodeHistoryReach,
  CodeHit,
  CodeListedChange,
  CodeListedRelease,
  CodeListedRevision,
  CodeListFilter,
  CodeListPage,
  CodeQueued,
  CodeQueueFilter,
  CodeReleaseFilter,
  CodeReleaseView,
  CodeRevisionFilter,
  CodeRoundEnd,
  CodeSearch,
  CodeTask,
  CodeWindow,
}

export type CodeRepositoryStatus = "active" | "inaccessible" | "out-of-scope"

/** A stored row with what the store keeps beside the record. */
export interface CodeStored<T> {
  id: number
  record: T
  deletedAt: number | null
}

export interface CodeStoredRepository extends CodeStored<CodeRepository> {
  status: CodeRepositoryStatus
  backfillFrom: number | null
  backfillDoneAt: number | null
}

export interface CodeStoredRevision extends CodeStored<CodeRevision> {
  /** Corrected commit date; `null` until the repository's backfill is done, which means "no pruning". */
  generation: number | null
  /** When a force-push or a deleted branch left no live ref reaching it. */
  unreachableAt: number | null
  filesStatus: "none" | "complete" | "truncated"
}

/** One head a ref had, oldest first: the open one is its head now. */
export interface CodeRefHead {
  revision: string
  observedAt: number
  endedAt: number | null
  /** `true`: the next head does not descend from this one; `null`: not known. */
  forced: boolean | null
}

/** What a change holds beyond its card, as last read. */
export interface CodeChangeParts {
  files: (CodeFile & { position: number })[]
  filesStatus: "none" | "complete" | "truncated"
  revisions: CodePartRecords["revisions"][]
  revisionsStatus: "none" | "complete" | "truncated"
  /** Live reviews' ids. */
  reviews: string[]
  /** Live comments' ids. */
  comments: string[]
  readAt: number | null
  reviewsReadAt: number | null
}

/** A repository's waiting work. */
export interface CodeQueueCount {
  repository: string
  waiting: number
  givenUp: number
}

/** How one page of a queued read ends: `next`, the page after it; `truncated`, the provider capped the list. */
export interface CodePageEnd {
  next?: string
  truncated?: boolean
}

/** The code domain's copy (docs/dev/CODE.md, The store): every method is one transaction. */
export interface CodeStore {
  /**
   * Upserts one page of a stream in one repository (`null` for repositories); a field a record leaves out keeps its
   * stored value, `null` clears it, and a key no domain type holds is refused. Resolves parents, ref heads, comment
   * parents and relations to rows already stored, and those stored rows to it; queues a changed change's read and a
   * revision's files. `state` is saved in the same transaction, as a cursor after the page. Answers how many changed.
   * A change's `parts` are saved with it as its queued read would save them (`saveGivenParts`), outside the count.
   */
  save<S extends CodeStream>(
    key: AccountKey,
    stream: S,
    repository: string | null,
    records: readonly CodeRecords[S][],
    now: number,
    state?: Record<string, string>,
  ): Promise<number>
  /** One page of the part a queued task reads; `items` absent keeps the stored list (a refused read). */
  savePart<P extends CodePart>(
    key: AccountKey,
    queued: CodeQueued,
    items: readonly CodePartRecords[P][] | undefined,
    end: CodePageEnd,
    now: number,
  ): Promise<number>
  /** One page of a queued revision's files. */
  saveFiles(
    key: AccountKey,
    queued: CodeQueued,
    files: readonly CodeFile[],
    end: CodePageEnd,
    now: number,
  ): Promise<number>
  queue(
    key: AccountKey,
    repository: string,
    task: { task: CodeTask; externalId: string; orderAt?: number },
    now: number,
  ): Promise<void>
  /** The task to read next: changes first, files last, newest first; `filter` keeps the drain to some of them. */
  nextQueued(key: AccountKey, filter?: CodeQueueFilter): Promise<CodeQueued | undefined>
  /** Drops a queued files read whose revision a stored change lists or merged as; answers whether it did. */
  dropCoveredFiles(key: AccountKey, queued: CodeQueued): Promise<boolean>
  /** One page of a queued walk from a head or a parent, saved with the task moved on or ended. */
  saveWalk(
    key: AccountKey,
    queued: CodeQueued,
    revisions: readonly CodeRevision[],
    next: string | undefined,
    now: number,
  ): Promise<number>
  /** A walk's start the provider no longer has (404): given up at once, its edges a boundary of the stored history. */
  walkGone(key: AccountKey, queued: CodeQueued, error: string, now: number): Promise<void>
  /**
   * The oldest commit time the walks reach (`--since-time`). A lower one than stored clears the boundaries and the
   * done mark, so the walks go on below; a higher one keeps the stored floor. Answers the floor in force.
   */
  floor(key: AccountKey, repository: string, since: number): Promise<number>
  /**
   * The end of a repository's revisions round: queues walks from edges still open (`queued` > 0: drain and call
   * again), else marks the backfill done, writes generations and checks moved heads for force-pushes.
   */
  finishRound(key: AccountKey, repository: string, now: number, options?: { graph?: boolean }): Promise<CodeRoundEnd>
  /** A change the provider says is gone: marked deleted, its tasks dropped. */
  removeChange(key: AccountKey, repository: string, change: string, now: number): Promise<void>
  /**
   * Queues a reviews read for open and recently closed changes read longer than `every` ago, at least 20 and `share`
   * of those due. Answers how many were due and queued.
   */
  queueReviews(
    key: AccountKey,
    now: number,
    options: { every: number; share: number },
  ): Promise<{ due: number; queued: number }>
  /** `--rescan`: tasks given up are read again. */
  rescanQueue(key: AccountKey): Promise<void>
  queueCounts(key: AccountKey): Promise<CodeQueueCount[]>
  failQueued(key: AccountKey, id: number, error: string, now: number): Promise<void>
  dropQueued(key: AccountKey, id: number): Promise<void>
  /**
   * One page of a deletion pass over a stream in one repository: the ids the provider listed are seen, and a deleted
   * one is live again. A comments pass names its `kind`: each kind is its own id space and its own pass.
   */
  markListed(
    key: AccountKey,
    stream: CodeStream,
    repository: string | null,
    ids: readonly string[],
    now: number,
    options?: { kind?: CodeComment["kind"] },
  ): Promise<number>
  /**
   * Marks deleted the live rows the pass that began at `started` did not list (an unlisted repository becomes
   * `inaccessible`), with `state` in the same transaction; a dry run counts them.
   */
  sweepUnlisted(
    key: AccountKey,
    stream: CodeStream,
    repository: string | null,
    started: number,
    now: number,
    options?: { dryRun?: boolean; kind?: CodeComment["kind"]; state?: Record<string, string> },
  ): Promise<number>
  /** Rows the source confirmed gone one by one, each marked deleted (a repository `inaccessible`) at once. */
  markGone(
    key: AccountKey,
    stream: CodeStream,
    repository: string | null,
    ids: readonly string[],
    now: number,
    options?: { kind?: CodeComment["kind"] },
  ): Promise<number>
  /** The ids of up to `limit` live rows the pass that began at `started` has not listed yet. */
  unlisted(
    key: AccountKey,
    stream: CodeStream,
    repository: string | null,
    started: number,
    options: { limit: number; kind?: CodeComment["kind"] },
  ): Promise<string[]>
  /** Live rows of a stream in one repository (the account's, for repositories and relations), comments of one kind. */
  count(
    key: AccountKey,
    stream: CodeStream,
    repository: string | null,
    options?: { kind?: CodeComment["kind"] },
  ): Promise<number>
  setStatus(key: AccountKey, repository: string, status: CodeRepositoryStatus, now: number): Promise<void>
  /** By the provider's id, `org/app` in any letter case, or a name alone when one repository has it. */
  repository(key: AccountKey, lookup: string): Promise<CodeStoredRepository | undefined>
  /** By its id, or a hex prefix of 7 or more that one revision has. */
  revision(key: AccountKey, repository: string, idOrPrefix: string): Promise<CodeStoredRevision | undefined>
  /** A ref by its id in the repository (`branch:main`), with every head it had. */
  ref(
    key: AccountKey,
    repository: string,
    ref: string,
  ): Promise<{ name: string; deletedAt: number | null; heads: CodeRefHead[] } | undefined>
  /** A change's files, revisions, reviews and comments as last read. */
  changeParts(key: AccountKey, repository: string, numberOrId: string): Promise<CodeChangeParts | undefined>
  /** By its number in the repository (`431`, `#431`) or the provider's id. */
  change(key: AccountKey, repository: string, numberOrId: string): Promise<CodeStored<CodeChange> | undefined>
  /**
   * Live changes, reviews, change comments and releases of active repositories by their words; words only, no
   * meaning yet. `capped`: an index offered more rows than are read for one search.
   */
  find(search: CodeSearch): Promise<{ items: CodeHit[]; hasMore: boolean; capped?: true }>
  /** What was said on a change (`CodeStored.id` from `change`): its author, live reviews and comments. */
  discussion(key: AccountKey, change: number): Promise<CodeDiscussion | undefined>
  /** The id of the change a review or a change comment is on, in the repository (its external id). */
  parentChange(
    key: AccountKey,
    repository: string,
    item: { review: string } | { comment: string; kind: CodeComment["kind"] },
  ): Promise<string | undefined>
  /** A release by its id in the repository (its external id), deleted ones too. */
  release(key: AccountKey, repository: string, id: string): Promise<CodeReleaseView | undefined>
  /**
   * Live changes newest change first, without their bodies. A repository or an author no row has is refused with
   * reason `code.reference`, never answered with an empty list.
   */
  changes(key: AccountKey, filter: CodeChangeFilter): Promise<CodeListPage<CodeListedChange>>
  /** Live revisions newest commit first, with how far back each repository's history reaches in the copy. */
  revisions(
    key: AccountKey,
    filter: CodeRevisionFilter,
  ): Promise<CodeListPage<CodeListedRevision> & { history: CodeHistoryReach[] }>
  /** Live releases newest first, those not published yet last. */
  releases(key: AccountKey, filter: CodeReleaseFilter): Promise<CodeListPage<CodeListedRelease>>
}

type Row = Record<string, unknown>

const text = (value: unknown) => (value === null || value === undefined ? null : String(value))
const time = (value: unknown) => (value === null || value === undefined ? null : Number(value))

const repositoryOf = (row: Row): CodeStoredRepository => ({
  id: Number(row.id),
  record: {
    externalId: String(row.external_id),
    nodeId: text(row.node_id),
    host: String(row.host),
    fullName: String(row.full_name),
    vcs: String(row.vcs) as CodeVcs,
    defaultRef: text(row.default_ref),
    visibility: text(row.visibility) as CodeRepository["visibility"],
    archived: Number(row.archived) === 1,
    forkOf: text(row.fork_of_external_id),
    description: text(row.description),
    language: text(row.language),
    license: text(row.license),
    url: text(row.url),
    createdAt: time(row.external_created_at),
    updatedAt: time(row.external_updated_at),
    pushedAt: time(row.pushed_at),
  },
  deletedAt: time(row.deleted_at),
  status: String(row.status) as CodeRepositoryStatus,
  backfillFrom: time(row.backfill_from),
  backfillDoneAt: time(row.backfill_done_at),
})

const revisionOf = (database: CacheDatabase, row: Row): CodeStoredRevision => ({
  id: Number(row.id),
  record: {
    externalId: String(row.external_id),
    author:
      row.author_name === null && row.author_email === null
        ? null
        : { name: text(row.author_name), email: text(row.author_email) },
    authoredAt: time(row.authored_at),
    committer:
      row.committer_name === null && row.committer_email === null
        ? null
        : { name: text(row.committer_name), email: text(row.committer_email) },
    committedAt: Number(row.committed_at),
    title: String(row.title),
    body: text(row.body),
    parents: database
      .prepare("SELECT parent_external_id FROM code_revision_parents WHERE revision_id = ? ORDER BY position")
      .all(Number(row.id))
      .map((one) => String(one.parent_external_id)),
    additions: time(row.additions),
    deletions: time(row.deletions),
    filesCount: time(row.files_count),
    url: text(row.url),
  },
  deletedAt: time(row.deleted_at),
  generation: time(row.generation),
  unreachableAt: time(row.unreachable_at),
  filesStatus: String(row.files_status) as CodeStoredRevision["filesStatus"],
})

/** The sync state that keeps when a repository's moved heads were last checked. */
const graphState = (repository: string) => `code:graph:${repository}`

const changeOf = (row: Row): CodeStored<CodeChange> => ({
  id: Number(row.id),
  record: {
    externalId: String(row.external_id),
    nodeId: text(row.node_id),
    number: Number(row.number),
    title: String(row.title),
    body: text(row.body),
    status: String(row.status) as CodeChange["status"],
    draft: Number(row.draft) === 1,
    reviewDecision: text(row.review_decision),
    sourceRef: text(row.source_ref),
    sourceRepository: text(row.source_repository_external_id),
    sourceRevision: text(row.source_revision_external_id),
    targetRef: text(row.target_ref),
    targetRevision: text(row.target_revision_external_id),
    mergeRevision: text(row.merge_revision_external_id),
    createdAt: Number(row.external_created_at),
    updatedAt: Number(row.external_updated_at),
    mergedAt: time(row.merged_at),
    closedAt: time(row.closed_at),
    additions: time(row.additions),
    deletions: time(row.deletions),
    filesCount: time(row.files_count),
    revisionsCount: time(row.revisions_count),
    url: text(row.url),
  },
  deletedAt: time(row.deleted_at),
})

export const codeStoreOver = (context: StoreContext): CodeStore => {
  const { database } = context
  const writing = <T>(key: AccountKey, body: (account: { id: number; provider: string }) => T) =>
    write(database, () => {
      const id = accountPk(context, key)
      const before = lastCodeIdentity(database)
      const result = body({ id, provider: key.provider })
      ownCodeActors(context, id, key.provider, before)
      return result
    })
  /** A read for an account the store never saw answers nothing, and opens no row for it. */
  const reading = <T>(key: AccountKey, body: (accountId: number) => T, none: T) =>
    read(database, () => {
      const accountId = findAccountPk(context, key)
      return accountId === undefined ? none : body(accountId)
    })
  /**
   * A live and readable repository first: a renamed or re-created one keeps its old row, `inaccessible` once a pass
   * missed it, under the same name.
   */
  const onlyLive = (lookup: string, found: Row[]): Row | undefined => {
    const live = found.filter((one) => one.deleted_at === null)
    const active = live.filter((one) => one.status === "active")
    if (active.length > 0 && active.length < live.length) return onlyLive(lookup, active)
    if (live.length > 1)
      throw new CliError(
        "validation_error",
        `${lookup} names ${live.length} repositories: ${live.map((one) => one.full_name).join(", ")}`,
        { reason: "code.ambiguous" },
      )
    return live[0] ?? found[0]
  }
  const repositoryRow = (accountId: number, lookup: string): Row | undefined => {
    const byId = database
      .prepare("SELECT * FROM code_repositories WHERE account_id = ? AND external_id = ?")
      .get(accountId, lookup)
    if (byId) return byId
    const { sql, params } = lookup.includes("/")
      ? repositoryByNameSql(accountId, lookup)
      : repositoriesByShortNameSql(accountId, lookup)
    return onlyLive(lookup, database.prepare(sql).all(...params))
  }

  const changeRow = (accountId: number, repository: string, numberOrId: string): Row | undefined => {
    const scope = repositoryRow(accountId, repository)
    if (!scope) return undefined
    const number = /^#?(\d+)$/.exec(numberOrId)?.[1]
    const byNumber = number === undefined ? undefined : changeByNumberSql(Number(scope.id), Number(number))
    // A provider's id is often all digits too (GitHub's REST id): a number no change has is tried as one.
    const byId = numberOrId.startsWith("#") ? undefined : changeByExternalIdSql(accountId, numberOrId)
    for (const lookup of [byNumber, byId]) {
      const row = lookup && database.prepare(lookup.sql).get(...lookup.params)
      if (row && Number(row.repository_id) === Number(scope.id)) return row
    }
    return undefined
  }

  /** The repository a list names, or every live, active one; a name no row has is refused. */
  const listScope = (accountId: number, filter: CodeListFilter) => {
    if (filter.repository === undefined) return activeRepositories(database, accountId)
    const row = repositoryRow(accountId, filter.repository)
    if (!row) throw unknownRepository(database, accountId, filter.repository)
    return [row]
  }

  return {
    changes: async (key, filter) =>
      reading(key, (accountId) => listChanges(database, accountId, listScope(accountId, filter), filter), {
        items: [],
        hasMore: false,
      }),
    revisions: async (key, filter) =>
      reading(key, (accountId) => listRevisions(database, accountId, listScope(accountId, filter), filter), {
        items: [],
        hasMore: false,
        history: [],
      }),
    releases: async (key, filter) =>
      reading(key, (accountId) => listReleases(database, listScope(accountId, filter), filter), {
        items: [],
        hasMore: false,
      }),
    find: (search) => findCode(context, search),
    discussion: async (key, change) =>
      reading(
        key,
        (accountId) =>
          database.prepare("SELECT 1 FROM code_changes WHERE id = ? AND account_id = ?").get(change, accountId)
            ? codeDiscussion(database, change)
            : undefined,
        undefined,
      ),
    parentChange: async (key, repository, item) =>
      reading(key, (accountId) => codeParentChange(database, accountId, repository, item), undefined),
    release: async (key, repository, id) =>
      reading(key, (accountId) => codeRelease(database, accountId, repository, id), undefined),
    save: async (key, stream, repository, records, now, state = {}) =>
      writing(key, (account) => {
        const changed = saveCodeRecords(database, account, stream, repository, records, now)
        // The count is of the stream's own records: a page of 25 pull requests saved reads as 25, not as their parts.
        if (stream === "changes" && repository !== null)
          saveGivenParts(database, account.id, repository, records as readonly CodeChange[], now)
        for (const [name, value] of Object.entries(state)) writeState(context, account.id, name, value)
        return changed
      }),
    savePart: async (key, queued, items, end, now) =>
      writing(key, (account) => saveQueuedPart(database, account.id, queued, items, end, now)),
    saveFiles: async (key, queued, files, end, now) =>
      writing(key, (account) => saveQueuedFiles(database, account.id, queued, files, end, now)),
    queue: async (key, repository, task, now) =>
      writing(key, (account) => {
        queueTask(database, account.id, repositoryRowOf(database, account.id, repository).id, task, now)
      }),
    nextQueued: async (key, filter) => reading(key, (accountId) => nextQueued(database, accountId, filter), undefined),
    dropCoveredFiles: async (key, queued) => writing(key, (account) => dropCoveredFiles(database, account.id, queued)),
    saveWalk: async (key, queued, revisions, next, now) =>
      writing(key, (account) => saveWalkPage(database, account, queued, revisions, next, now)),
    walkGone: async (key, queued, error, now) =>
      writing(key, (account) => walkGone(database, account.id, queued, error, now)),
    floor: async (key, repository, since) =>
      writing(key, (account) => setFloor(database, account.id, repository, since, context.now())),
    finishRound: async (key, repository, now, { graph = true } = {}) =>
      writing(key, (account) => {
        const name = graphState(repository)
        const kept = syncStateOf(context, account.id, name)?.value
        const end = finishCodeRound(database, account.id, repository, now, {
          graph,
          checkedSince: kept === undefined ? undefined : Number(kept),
        })
        // Heads that ended at this round's time are checked now; the next round starts after it.
        if (end.backfillDone && graph) writeState(context, account.id, name, String(now + 1))
        return end
      }),
    removeChange: async (key, repository, change, now) =>
      writing(key, (account) => removeChange(database, account.id, repository, change, now)),
    queueReviews: async (key, now, options) =>
      writing(key, (account) => queueReviews(database, account.id, now, options)),
    rescanQueue: async (key) =>
      writing(key, (account) => {
        database
          .prepare("UPDATE code_sync_queue SET given_up_at = NULL, attempts = 0, error = NULL WHERE account_id = ?")
          .run(account.id)
      }),
    queueCounts: async (key) =>
      reading(
        key,
        (accountId) =>
          database
            .prepare(
              "SELECT r.external_id, count(q.id) AS waiting, count(q.given_up_at) AS given_up " +
                "FROM code_repositories r LEFT JOIN code_sync_queue q ON q.repository_id = r.id " +
                "WHERE r.account_id = ? GROUP BY r.id ORDER BY r.id",
            )
            .all(accountId)
            .map((row) => ({
              repository: String(row.external_id),
              waiting: Number(row.waiting) - Number(row.given_up),
              givenUp: Number(row.given_up),
            })),
        [],
      ),
    failQueued: async (key, id, error, now) =>
      writing(key, (account) => {
        failQueued(database, account.id, id, error, now)
      }),
    dropQueued: async (key, id) =>
      writing(key, (account) => {
        dropQueued(database, account.id, id)
      }),
    markListed: async (key, stream, repository, ids, now, options = {}) =>
      writing(key, (account) => markListed(database, account.id, stream, repository, ids, now, options.kind)),
    sweepUnlisted: async (key, stream, repository, started, now, { state = {}, ...options } = {}) =>
      writing(key, (account) => {
        const swept = sweepUnlisted(database, account.id, stream, repository, started, now, options)
        if (!options.dryRun)
          for (const [name, value] of Object.entries(state)) writeState(context, account.id, name, value)
        return swept
      }),
    markGone: async (key, stream, repository, ids, now, options = {}) =>
      writing(key, (account) => markGone(database, account.id, stream, repository, ids, now, options.kind)),
    unlisted: async (key, stream, repository, started, options) =>
      reading(key, (accountId) => unlistedIds(database, accountId, stream, repository, started, options), []),
    count: async (key, stream, repository, options = {}) =>
      reading(key, (accountId) => countLive(database, accountId, stream, repository, options.kind), 0),
    setStatus: async (key, repository, status, now) =>
      writing(key, (account) => {
        const id = repositoryRowOf(database, account.id, repository).id
        database
          .prepare(
            "UPDATE code_repositories SET status = ?, status_changed_at = ?, updated_at = ? WHERE id = ? AND status <> ?",
          )
          .run(status, now, now, id, status)
      }),
    repository: async (key, lookup) =>
      reading(
        key,
        (accountId) => {
          const row = repositoryRow(accountId, lookup)
          return row ? repositoryOf(row) : undefined
        },
        undefined,
      ),
    revision: async (key, repository, idOrPrefix) =>
      reading(
        key,
        (accountId) => {
          const scope = repositoryRow(accountId, repository)
          if (!scope) return undefined
          const exact = revisionSql(Number(scope.id), idOrPrefix)
          const row = database.prepare(exact.sql).get(...exact.params)
          if (row) return revisionOf(database, row)
          if (String(scope.vcs) !== "git" && String(scope.vcs) !== "hg") return undefined
          if (!/^[0-9a-f]{7,40}$/i.test(idOrPrefix)) return undefined
          const prefix = revisionsByPrefixSql(Number(scope.id), idOrPrefix)
          const found = database.prepare(prefix.sql).all(...prefix.params)
          if (found.length > 1)
            throw new CliError(
              "validation_error",
              `${idOrPrefix} starts more than one revision: ${found.map((one) => one.external_id).join(", ")}`,
              { reason: "code.ambiguous" },
            )
          return found[0] ? revisionOf(database, found[0]) : undefined
        },
        undefined,
      ),
    change: async (key, repository, numberOrId) =>
      reading(
        key,
        (accountId) => {
          const row = changeRow(accountId, repository, numberOrId)
          return row ? changeOf(row) : undefined
        },
        undefined,
      ),
    ref: async (key, repository, ref) =>
      reading(
        key,
        (accountId) => {
          const scope = repositoryRow(accountId, repository)
          const row =
            scope &&
            database
              .prepare("SELECT id, name, deleted_at FROM code_refs WHERE repository_id = ? AND external_id = ?")
              .get(Number(scope.id), ref)
          if (!row) return undefined
          const heads = database
            .prepare("SELECT * FROM code_ref_heads WHERE ref_id = ? ORDER BY id")
            .all(Number(row.id))
            .map((one) => ({
              revision: String(one.revision_external_id),
              observedAt: Number(one.observed_at),
              endedAt: time(one.ended_at),
              forced: one.forced === null ? null : Number(one.forced) === 1,
            }))
          return { name: String(row.name), deletedAt: time(row.deleted_at), heads }
        },
        undefined,
      ),
    changeParts: async (key, repository, numberOrId) =>
      reading(
        key,
        (accountId) => {
          const row = changeRow(accountId, repository, numberOrId)
          if (!row) return undefined
          const id = Number(row.id)
          const ids = (sql: string) =>
            database
              .prepare(sql)
              .all(id)
              .map((one) => String(one.external_id))
          return {
            files: database
              .prepare("SELECT * FROM code_change_files WHERE change_id = ? ORDER BY position, path")
              .all(id)
              .map((one) => ({
                path: String(one.path),
                oldPath: text(one.old_path),
                status: String(one.status) as CodeFile["status"],
                additions: time(one.additions),
                deletions: time(one.deletions),
                position: Number(one.position),
              })),
            filesStatus: String(row.files_status) as CodeChangeParts["filesStatus"],
            revisions: database
              .prepare(
                "SELECT revision_external_id, position FROM code_change_revisions WHERE change_id = ? " +
                  "ORDER BY position",
              )
              .all(id)
              .map((one) => ({ revision: String(one.revision_external_id), position: Number(one.position) })),
            revisionsStatus: String(row.revisions_status) as CodeChangeParts["revisionsStatus"],
            reviews: ids("SELECT external_id FROM code_reviews WHERE change_id = ? AND deleted_at IS NULL ORDER BY id"),
            comments: ids(
              "SELECT external_id FROM code_comments WHERE commentable_type = 'code_change' AND commentable_id = ? " +
                "AND deleted_at IS NULL ORDER BY id",
            ),
            readAt: time(row.read_at),
            reviewsReadAt: time(row.reviews_read_at),
          }
        },
        undefined,
      ),
  }
}
