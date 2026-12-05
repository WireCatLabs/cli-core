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
