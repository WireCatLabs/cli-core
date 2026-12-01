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
