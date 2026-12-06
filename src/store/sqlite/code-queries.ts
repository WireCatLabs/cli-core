import type { SqlValue } from "../driver.js"
import { fold } from "../normalize.js"

/**
 * The SQL of the code domain's lookups, as pure functions, so `code-indexes.test.ts` plans the exact text the store
 * runs (docs/dev/CODE.md, "The index contract tests").
 */
export interface CodeSql {
  sql: string
  params: SqlValue[]
}

/** `org/app` as the provider names it now, in one letter case: `code_repositories_by_name`. */
export const repositoryByNameSql = (accountId: number, fullName: string): CodeSql => ({
  sql: "SELECT * FROM code_repositories WHERE account_id = ? AND full_name_folded = ?",
  params: [accountId, fold(fullName)],
})

/** A repository by its name alone (`app` for `org/app`); the store refuses more than one. */
export const repositoriesByShortNameSql = (accountId: number, name: string): CodeSql => {
  const folded = fold(name)
  return {
    sql:
      "SELECT * FROM code_repositories WHERE account_id = ? " +
      "AND substr('/' || full_name_folded, -length(?) - 1) = '/' || ? ORDER BY full_name_folded",
    params: [accountId, folded, folded],
  }
}

export const revisionSql = (repositoryId: number, externalId: string): CodeSql => ({
  sql: "SELECT * FROM code_revisions WHERE repository_id = ? AND external_id = ?",
  params: [repositoryId, externalId],
})

/**
 * A hex prefix as a range on `UNIQUE (repository_id, external_id)`: `a1b2c3d` reads `>= 'a1b2c3d' AND < 'a1b2c3e'`.
 * Two rows come back at most, so the store can refuse an ambiguous prefix with both as candidates. Only a hex id of
 * 7 to 40 characters is a prefix. The caller picks this by the repository's `vcs`: a numeric id (Subversion,
 * Perforce) matches exactly, by `revisionSql`, even when it looks like hex.
 */
export const revisionsByPrefixSql = (repositoryId: number, prefix: string): CodeSql => {
  const lower = prefix.toLowerCase()
  if (!/^[0-9a-f]{7,40}$/.test(lower)) throw new Error(`not a revision prefix: ${prefix}`)
  const upper = lower.slice(0, -1) + String.fromCharCode(lower.charCodeAt(lower.length - 1) + 1)
  return {
    sql:
      "SELECT * FROM code_revisions WHERE repository_id = ? AND external_id >= ? AND external_id < ? " +
      "ORDER BY external_id LIMIT 2",
    params: [repositoryId, lower, upper],
  }
}

export const changeByNumberSql = (repositoryId: number, number: number): CodeSql => ({
  sql: "SELECT * FROM code_changes WHERE repository_id = ? AND number = ?",
  params: [repositoryId, number],
})

export const changeByExternalIdSql = (accountId: number, externalId: string): CodeSql => ({
  sql: "SELECT * FROM code_changes WHERE account_id = ? AND external_id = ?",
  params: [accountId, externalId],
})

export const releaseByTagSql = (repositoryId: number, tagName: string): CodeSql => ({
  sql: "SELECT * FROM code_releases WHERE repository_id = ? AND tag_name = ?",
  params: [repositoryId, tagName],
})

/** The texts `store.code.find` reads, each its own word index (docs/dev/CODE.md, "Search"). */
export type CodeWordIndex = "change" | "review" | "comment" | "release"

const WORD_HITS: Record<CodeWordIndex, { index: string; from: string; filter: string }> = {
  change: {
    index: "code_change_words",
    from: "JOIN code_changes x ON x.id = w.rowid JOIN code_repositories r ON r.id = x.repository_id",
    filter: "",
  },
  review: {
    index: "code_review_words",
    from:
      "JOIN code_reviews x ON x.id = w.rowid JOIN code_changes c ON c.id = x.change_id " +
      "JOIN code_repositories r ON r.id = c.repository_id",
    filter: " AND c.deleted_at IS NULL",
  },
  // Only a change's comments: a revision's or a release's has no command that opens it yet.
  comment: {
    index: "code_comment_words",
    from:
      "JOIN code_comments x ON x.id = w.rowid JOIN code_changes c ON c.id = x.commentable_id " +
      "JOIN code_repositories r ON r.id = x.repository_id",
    filter: " AND +x.commentable_type = 'code_change' AND c.deleted_at IS NULL",
  },
  release: {
    index: "code_release_words",
    from: "JOIN code_releases x ON x.id = w.rowid JOIN code_repositories r ON r.id = x.repository_id",
    filter: "",
  },
}

/**
 * One word index's live rows that may hold the words, in the index's own order, at most `limit`: of a live, active
 * repository, a review's or a comment's change live too; `accountIds` absent, every account's. The filters beside the
 * hits carry a unary `+`, so SQLite reads the index first and each row by its id (docs/dev/CODE.md, "Word hits join by
 * id").
 */
export const codeWordHitsSql = (
  kind: CodeWordIndex,
  match: string,
  accountIds: readonly number[] | undefined,
  limit: number,
): CodeSql => {
  const { index, from, filter } = WORD_HITS[kind]
  const accounts = accountIds === undefined ? "" : ` AND +x.account_id IN (${accountIds.map(() => "?").join(", ")})`
  return {
    sql:
      `SELECT x.id FROM (SELECT rowid, rank FROM ${index} WHERE ${index} MATCH ?) w ${from} ` +
      `WHERE +x.deleted_at IS NULL AND +r.deleted_at IS NULL AND +r.status = 'active'${filter}${accounts} ` +
      "ORDER BY w.rank, x.id DESC LIMIT ?",
    params: [match, ...(accountIds ?? []), limit],
  }
}

/**
 * The changes that brought a full sha, each once with the first route that found it: a revision the change holds (1),
 * one it landed as (2), and the change's own merge revision (3, the only route before `merge_method` is known).
 */
export const changesOfRevisionSql = (repositoryId: number, sha: string): CodeSql => ({
  sql:
    "SELECT change_id, min(route) AS route FROM (" +
    "SELECT change_id, 1 AS route FROM code_change_revisions WHERE repository_id = ? AND revision_external_id = ? " +
    "UNION ALL SELECT change_id, 2 FROM code_change_revisions WHERE repository_id = ? AND landed_external_id = ? " +
    "UNION ALL SELECT id, 3 FROM code_changes WHERE repository_id = ? AND merge_revision_external_id = ?" +
    ") GROUP BY change_id ORDER BY route, change_id",
  params: [repositoryId, sha, repositoryId, sha, repositoryId, sha],
})

/** A time window of a list, both ends taken (epoch ms). */
export interface CodeWindow {
  from?: number
  until?: number
}

/**
 * What every code list reads: the account's repositories (never empty) and one page, `limit + 1` rows to tell
 * `hasMore`. The account is named too, for `code_changes_by_merged`.
 */
export interface CodeListScope {
  accountId: number
  repositoryIds: readonly number[]
  limit: number
  offset: number
}

const marks = (values: readonly unknown[]) => values.map(() => "?").join(", ")

const add = (params: SqlValue[], ...lists: (readonly SqlValue[])[]) => {
  for (const list of lists) for (const value of list) params.push(value)
}

const windowOf = (column: string, window: CodeWindow | undefined, where: string[], params: SqlValue[]) => {
  if (window?.from !== undefined) {
    where.push(`${column} >= ?`)
    params.push(window.from)
  }
  if (window?.until !== undefined) {
    where.push(`${column} <= ?`)
    params.push(window.until)
  }
}

const authorColumn = (alias: string) =>
  `(SELECT coalesce(i.login, i.name) FROM code_identities i WHERE i.id = ${alias}.author_identity_id)`

/**
 * One page of a list. With an author the repositories are a filter beside the author index (`+`): left to itself,
 * SQLite read every change of the repositories and kept the author's. `byAccount: false` keeps the account a filter
 * too, so a table whose account index serves no list (revisions, releases) is read by repository and time.
 */
const listSql = (
  from: string,
  scope: CodeListScope & { authorIds?: readonly number[] },
  where: string[],
  params: SqlValue[],
  { order, author, byAccount = true }: { order: string; author: string; byAccount?: boolean },
): CodeSql => ({
  sql:
    `SELECT x.*, r.full_name, r.external_id AS repository_external_id, ${author} AS author ` +
    `FROM ${from} x JOIN code_repositories r ON r.id = x.repository_id ` +
    `WHERE ${byAccount ? "" : "+"}x.account_id = ? ` +
    `AND ${scope.authorIds ? "+" : ""}x.repository_id IN (${marks(scope.repositoryIds)})` +
    `${where.map((one) => ` AND ${one}`).join("")} AND x.deleted_at IS NULL ORDER BY ${order} LIMIT ? OFFSET ?`,
  params: [scope.accountId, ...scope.repositoryIds, ...params, scope.limit + 1, scope.offset],
})

/**
 * Identities by login in any letter case, by the provider's id, or by e-mail: as typed or in lower case on
 * `code_identities_by_email`, and a commit signature's own key (`email:<lower case>`).
 */
export const identitiesSql = (accountId: number, given: string): CodeSql => ({
  sql:
    "SELECT id FROM code_identities WHERE account_id = ? AND login_folded = ? " +
    "UNION SELECT id FROM code_identities WHERE account_id = ? AND external_id IN (?, ?) " +
    "UNION SELECT id FROM code_identities WHERE email IN (?, ?) AND +account_id = ?",
  params: [
    accountId,
    fold(given),
    accountId,
    given,
    `email:${given.toLowerCase()}`,
    given,
    given.toLowerCase(),
    accountId,
  ],
})

export interface CodeChangesQuery extends CodeListScope {
  states?: readonly string[]
  authorIds?: readonly number[]
  created?: CodeWindow
  updated?: CodeWindow
  merged?: CodeWindow
}

/**
 * Changes newest change first, or newest merge first when a merged window is given: `code_changes_by_status` per
 * repository, `_by_author`, `_by_merged`.
 */
export const changesListSql = (query: CodeChangesQuery): CodeSql => {
  const where: string[] = []
  const params: SqlValue[] = []
  if (query.states?.length) {
    where.push(`x.status IN (${marks(query.states)})`)
    add(params, query.states)
  }
  if (query.authorIds) {
    where.push(`x.author_identity_id IN (${marks(query.authorIds)})`)
    add(params, query.authorIds)
  }
  windowOf("x.external_created_at", query.created, where, params)
  windowOf("x.external_updated_at", query.updated, where, params)
  windowOf("x.merged_at", query.merged, where, params)
  return listSql("code_changes", query, where, params, {
    order: query.merged ? "x.merged_at DESC, x.id DESC" : "x.external_updated_at DESC, x.id DESC",
    author: authorColumn("x"),
  })
}

/**
 * A path as one range on the path indexes, with the bytes between the name and its `/` (`src/auth.ts` beside
 * `src/auth`) filtered out after it: the file itself and everything under the folder.
 */
const pathRange = (column: string, path: string): { sql: string; params: SqlValue[] } => {
  const name = path.replace(/\/+$/, "")
  return {
    sql: `${column} >= ? AND ${column} < ? AND (${column} = ? OR substr(${column}, length(?) + 1, 1) = '/')`,
    params: [name, `${name}0`, name, name],
  }
}

export interface CodeRevisionsQuery extends CodeListScope {
  authorIds?: readonly number[]
  committed?: CodeWindow
  path?: string
}

/**
 * Revisions newest commit first: `code_revisions_by_time` per repository, `_by_author`. A path reads the revision's
 * own files and, for a revision with none, the files of a change that holds it or merged as it: the sync reads no
 * files for those (`revisionFiles: "outside-changes"`, `dropCoveredFiles`).
 */
export const revisionsListSql = (query: CodeRevisionsQuery): CodeSql => {
  const where: string[] = []
  const params: SqlValue[] = []
  if (query.authorIds) {
    where.push(`x.author_identity_id IN (${marks(query.authorIds)})`)
    add(params, query.authorIds)
  }
  windowOf("x.committed_at", query.committed, where, params)
  if (query.path !== undefined) {
    const repositories = marks(query.repositoryIds)
    const own = pathRange("f.path", query.path)
    const held = pathRange("g.path", query.path)
    where.push(
      "x.id IN (" +
        `SELECT f.revision_id FROM code_revision_files f WHERE f.repository_id IN (${repositories}) AND ${own.sql} ` +
        "UNION SELECT v.revision_id FROM code_change_files g JOIN code_change_revisions v ON v.change_id = g.change_id " +
        `WHERE g.repository_id IN (${repositories}) AND ${held.sql} AND v.revision_id IS NOT NULL ` +
        "AND NOT EXISTS (SELECT 1 FROM code_revision_files o WHERE o.revision_id = v.revision_id) " +
        "UNION SELECT m.id FROM code_change_files g JOIN code_changes c ON c.id = g.change_id " +
        "JOIN code_revisions m ON m.repository_id = c.repository_id AND m.external_id = c.merge_revision_external_id " +
        `WHERE g.repository_id IN (${repositories}) AND ${held.sql} AND c.deleted_at IS NULL ` +
        "AND NOT EXISTS (SELECT 1 FROM code_revision_files o WHERE o.revision_id = m.id))",
    )
    add(params, query.repositoryIds, own.params, query.repositoryIds, held.params, query.repositoryIds, held.params)
  }
  return listSql("code_revisions", query, where, params, {
    order: "x.committed_at DESC, x.id DESC",
    author: "coalesce((SELECT i.login FROM code_identities i WHERE i.id = x.author_identity_id), x.author_name)",
    byAccount: false,
  })
}

export interface CodeReleasesQuery extends CodeListScope {
  published?: CodeWindow
}

/** Releases newest first, drafts with no time last: `code_releases_by_time` per repository. */
export const releasesListSql = (query: CodeReleasesQuery): CodeSql => {
  const where: string[] = []
  const params: SqlValue[] = []
  windowOf("x.published_at", query.published, where, params)
  return listSql("code_releases", query, where, params, {
    order: "x.published_at DESC, x.id DESC",
    author: authorColumn("x"),
    byAccount: false,
  })
}
