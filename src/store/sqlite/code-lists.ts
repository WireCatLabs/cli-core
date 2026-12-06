import { CliError } from "@wirecat/cli-base"
import type { CodeChange } from "../../domain/code.js"
import type { CacheDatabase } from "../driver.js"
import { fold } from "../normalize.js"
import {
  type CodeSql,
  type CodeWindow,
  changesListSql,
  identitiesSql,
  releasesListSql,
  revisionsListSql,
} from "./code-queries.js"

export type { CodeWindow }

/** One page of a code list; `repository` absent reads every live, active repository of the account. */
export interface CodeListFilter {
  /** By the provider's id, `org/app` in any letter case, or a name alone when one repository has it. */
  repository?: string
  limit: number
  offset: number
}

/** `author` is a login in any letter case, the provider's id or an e-mail. */
export interface CodeChangeFilter extends CodeListFilter {
  states?: readonly CodeChange["status"][]
  author?: string
  created?: CodeWindow
  updated?: CodeWindow
  merged?: CodeWindow
}

export interface CodeRevisionFilter extends CodeListFilter {
  author?: string
  committed?: CodeWindow
  /** A file, or a folder and everything under it. */
  path?: string
}

export interface CodeReleaseFilter extends CodeListFilter {
  published?: CodeWindow
}

/** Where a listed row lives: the repository's provider id (for its `code:` ref) and its `org/app`. */
interface Listed {
  repository: { externalId: string; fullName: string }
  author: string | null
}

export interface CodeListedChange extends Listed {
  record: Omit<CodeChange, "body">
}

export interface CodeListedRevision extends Listed {
  externalId: string
  title: string
  committedAt: number
  url: string | null
}

export interface CodeListedRelease extends Listed {
  externalId: string
  tagName: string
  name: string
  prerelease: boolean
  publishedAt: number | null
  url: string | null
}

/** How far back a repository's history is in the copy: `from` the oldest commit time walked to, `done` the walk ended. */
export interface CodeHistoryReach {
  repository: string
  from: number | null
  done: boolean
}

export interface CodeListPage<T> {
  items: T[]
  hasMore: boolean
}

type Row = Record<string, unknown>

const text = (value: unknown) => (value === null || value === undefined ? null : String(value))
const time = (value: unknown) => (value === null || value === undefined ? null : Number(value))

const listed = (row: Row): Listed => ({
  repository: { externalId: String(row.repository_external_id), fullName: String(row.full_name) },
  author: text(row.author),
})

const pageOf = <T>(database: CacheDatabase, query: CodeSql, limit: number, map: (row: Row) => T): CodeListPage<T> => {
  const rows = database.prepare(query.sql).all(...query.params)
  return { items: rows.slice(0, limit).map(map), hasMore: rows.length > limit }
}

/** A repository row the store resolved, or every live, active one of the account. */
export type RepositoryScope = Row[]

/** The account's live, active repositories: what a list without `repository` reads. */
export const activeRepositories = (database: CacheDatabase, accountId: number): RepositoryScope =>
  database
    .prepare(
      "SELECT * FROM code_repositories WHERE account_id = ? AND deleted_at IS NULL AND status = 'active' ORDER BY id",
    )
    .all(accountId)

export const unknownRepository = (database: CacheDatabase, accountId: number, given: string): CliError => {
  const names = database
    .prepare(
      "SELECT full_name FROM code_repositories WHERE account_id = ? AND deleted_at IS NULL ORDER BY full_name LIMIT 10",
    )
    .all(accountId)
    .map((row) => String(row.full_name))
  return new CliError(
    "validation_error",
    `no repository ${given} in the copy${names.length ? `; it holds ${names.join(", ")}` : "; run sync first"}`,
    { reason: "code.reference" },
  )
}

/** The identities an author names; none is refused with the logins that hold its letters, never an empty list. */
export const authorIds = (database: CacheDatabase, accountId: number, given: string): number[] => {
  const query = identitiesSql(accountId, given)
  const ids = database
    .prepare(query.sql)
    .all(...query.params)
    .map((row) => Number(row.id))
  if (ids.length) return ids
  const near = database
    .prepare(
      "SELECT DISTINCT login FROM code_identities WHERE account_id = ? AND login_folded LIKE ? ESCAPE '\\' " +
        "ORDER BY login LIMIT 10",
    )
    .all(accountId, `%${fold(given).replace(/[\\%_]/g, "\\$&")}%`)
    .map((row) => String(row.login))
  throw new CliError(
    "validation_error",
    `no author ${given} in the copy${near.length ? `; near: ${near.join(", ")}` : ""}`,
    { reason: "code.reference" },
  )
}

const scopeOf = (repositories: RepositoryScope, { limit, offset }: CodeListFilter) => ({
  accountId: Number(repositories[0]?.account_id),
  repositoryIds: repositories.map((row) => Number(row.id)),
  limit,
  offset,
})

export const listChanges = (
  database: CacheDatabase,
  accountId: number,
  repositories: RepositoryScope,
  filter: CodeChangeFilter,
): CodeListPage<CodeListedChange> => {
  if (repositories.length === 0) return { items: [], hasMore: false }
  const query = changesListSql({
    ...scopeOf(repositories, filter),
    ...(filter.states?.length ? { states: filter.states } : {}),
    ...(filter.author === undefined ? {} : { authorIds: authorIds(database, accountId, filter.author) }),
    ...(filter.created ? { created: filter.created } : {}),
    ...(filter.updated ? { updated: filter.updated } : {}),
    ...(filter.merged ? { merged: filter.merged } : {}),
  })
  return pageOf(database, query, filter.limit, (row) => ({
    ...listed(row),
    record: {
      externalId: String(row.external_id),
      nodeId: text(row.node_id),
      number: Number(row.number),
      title: String(row.title),
      status: String(row.status) as CodeChange["status"],
      draft: Number(row.draft) === 1,
      reviewDecision: text(row.review_decision),
      sourceRef: text(row.source_ref),
      targetRef: text(row.target_ref),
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
  }))
}

export const listRevisions = (
  database: CacheDatabase,
  accountId: number,
  repositories: RepositoryScope,
  filter: CodeRevisionFilter,
): CodeListPage<CodeListedRevision> & { history: CodeHistoryReach[] } => {
  const history = repositories.map((row) => ({
    repository: String(row.full_name),
    from: time(row.backfill_from),
    done: row.backfill_done_at !== null && row.backfill_done_at !== undefined,
  }))
  if (repositories.length === 0) return { items: [], hasMore: false, history }
  const query = revisionsListSql({
    ...scopeOf(repositories, filter),
    ...(filter.author === undefined ? {} : { authorIds: authorIds(database, accountId, filter.author) }),
    ...(filter.committed ? { committed: filter.committed } : {}),
    ...(filter.path === undefined ? {} : { path: filter.path }),
  })
  return {
    ...pageOf(database, query, filter.limit, (row) => ({
      ...listed(row),
      externalId: String(row.external_id),
      title: String(row.title),
      committedAt: Number(row.committed_at),
      url: text(row.url),
    })),
    history,
  }
}

export const listReleases = (
  database: CacheDatabase,
  repositories: RepositoryScope,
  filter: CodeReleaseFilter,
): CodeListPage<CodeListedRelease> => {
  if (repositories.length === 0) return { items: [], hasMore: false }
  const query = releasesListSql({
    ...scopeOf(repositories, filter),
    ...(filter.published ? { published: filter.published } : {}),
  })
  return pageOf(database, query, filter.limit, (row) => ({
    ...listed(row),
    externalId: String(row.external_id),
    tagName: String(row.tag_name),
    name: text(row.name) ?? String(row.tag_name),
    prerelease: Number(row.prerelease) === 1,
    publishedAt: time(row.published_at),
    url: text(row.url),
  }))
}
