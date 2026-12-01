import { CliError } from "@wirecat/cli-base"
import type { CodeChangeRevision, CodeFile, CodePart, CodePartRecords, CodeStream } from "../../domain/code.js"
import type { CacheDatabase } from "../driver.js"
import { CODE_TABLES, type CodeTask, checkCodeRecord, dropQueued, PARTS, scopeWhere, upsertRow } from "./code-rows.js"
import { saveComment, saveReview } from "./code-save.js"

const MAX_ATTEMPTS = 3

/** One waiting task, as the drain reads it. */
export interface CodeQueued {
  id: number
  repository: string
  task: CodeTask
  /** The change, revision or parent the task reads. */
  externalId: string
  /** The part to read next, for a change or reviews task. */
  part?: CodePart
  /** The page of it to read, or none for its first. */
  page?: string
  attempts: number
}

/**
 * The task to read next across every repository of the account: the lowest priority, then files newest first by
 * their revision's time, then the oldest queued (`code_sync_queue_next`), so no repository waits behind another's.
 */
export const NEXT_QUEUED =
  "SELECT q.id, q.task, q.external_id, q.part, q.page, q.attempts, r.external_id AS repository " +
  "FROM code_sync_queue q JOIN code_repositories r ON r.id = q.repository_id " +
  "WHERE q.account_id = ? AND q.given_up_at IS NULL ORDER BY q.priority, q.order_at DESC, q.id LIMIT 1"

export const nextQueued = (database: CacheDatabase, accountId: number): CodeQueued | undefined => {
  const row = database.prepare(NEXT_QUEUED).get(accountId)
  if (!row) return undefined
  const task = String(row.task) as CodeTask
  return {
    id: Number(row.id),
    repository: String(row.repository),
    task,
    externalId: String(row.external_id),
    ...(PARTS[task] ? { part: (row.part ?? PARTS[task]?.[0]) as CodePart } : {}),
    ...(row.page === null ? {} : { page: String(row.page) }),
    attempts: Number(row.attempts),
  }
}

/** A read that failed counts an attempt; at the third the task is given up until a rescan clears it. */
export const failQueued = (database: CacheDatabase, accountId: number, id: number, error: string, now: number) =>
  database
    .prepare(
      "UPDATE code_sync_queue SET attempts = attempts + 1, error = ?, " +
        "given_up_at = CASE WHEN attempts + 1 >= ? THEN ? END WHERE id = ? AND account_id = ?",
    )
    .run(error, MAX_ATTEMPTS, now, id, accountId)

const changeOf = (database: CacheDatabase, accountId: number, externalId: string) =>
  database
    .prepare("SELECT id, repository_id FROM code_changes WHERE account_id = ? AND external_id = ?")
    .get(accountId, externalId) as { id: number; repository_id: number } | undefined

/**
 * One page of the part a queued change task reads, saved with the task moved on. The part's rows are written at the
 * time its first page was read, and its last page removes the rows older than that, so a stop between pages keeps the
 * old list plus what was read, never less. `items` absent (a refused read) moves on and keeps what is stored; `[]` on
 * the last page clears it. The last page of the last part ends the task.
 */
export const saveQueuedPart = <P extends CodePart>(
  database: CacheDatabase,
  accountId: number,
  queued: CodeQueued,
  items: readonly CodePartRecords[P][] | undefined,
  { next, truncated = false }: { next?: string; truncated?: boolean },
  now: number,
): number => {
  const parts = PARTS[queued.task] as readonly CodePart[]
  const part = queued.part as P
  const change = changeOf(database, accountId, queued.externalId)
  if (!change) {
    dropQueued(database, accountId, queued.id)
    return 0
  }
  const startedRow = database.prepare("SELECT part_started_at FROM code_sync_queue WHERE id = ?").get(queued.id)
  const started = Number(startedRow?.part_started_at ?? now)
  let changed = 0
  if (items !== undefined) {
    for (const [index, item] of items.entries()) {
      if (part === "files") {
        const file = item as CodeFile
        checkCodeRecord("files", file)
        changed += Number(
          upsertRow(database, "code_change_files", ["change_id", "path"], {
            change_id: change.id,
            path: file.path,
            position: index,
            repository_id: change.repository_id,
            old_path: file.oldPath,
            status: file.status,
            additions: file.additions,
            deletions: file.deletions,
            read_at: started,
          }).changed,
        )
      }
      if (part === "revisions") {
        const revision = item as CodeChangeRevision
        checkCodeRecord("changeRevisions", revision)
        const stored = database
          .prepare("SELECT id FROM code_revisions WHERE repository_id = ? AND external_id = ?")
          .get(change.repository_id, revision.revision)
        changed += Number(
          upsertRow(database, "code_change_revisions", ["change_id", "revision_external_id"], {
            change_id: change.id,
            revision_external_id: revision.revision,
            position: revision.position,
            repository_id: change.repository_id,
            revision_id: stored ? Number(stored.id) : null,
            read_at: started,
          }).changed,
        )
      }
      if (part === "reviews")
        changed += Number(saveReview(database, accountId, item as CodePartRecords["reviews"], started, now))
      if (part === "comments")
        changed += Number(
          saveComment(database, accountId, change.repository_id, item as CodePartRecords["comments"], started, now)
            .changed,
        )
    }
  }
  if (next !== undefined) {
    database
      .prepare("UPDATE code_sync_queue SET page = ?, part_started_at = ? WHERE id = ?")
      .run(next, started, queued.id)
    return changed
  }
  if (items !== undefined) changed += endPart(database, change.id, part, started, truncated, now)
  const following = parts[parts.indexOf(part) + 1]
  if (following)
    database
      .prepare("UPDATE code_sync_queue SET part = ?, page = NULL, part_started_at = NULL WHERE id = ?")
      .run(following, queued.id)
  else {
    dropQueued(database, accountId, queued.id)
    database
      .prepare(
        "UPDATE code_changes SET reviews_read_at = ?, read_at = CASE WHEN ? THEN ? ELSE read_at END WHERE id = ?",
      )
      .run(now, Number(queued.task === "change"), now, change.id)
  }
  return changed
}

/** The last page of a part: the rows an earlier read left and this one did not list go, or are marked deleted. */
const endPart = (
  database: CacheDatabase,
  changeId: number,
  part: CodePart,
  started: number,
  truncated: boolean,
  now: number,
): number => {
  const status = truncated ? "truncated" : "complete"
  if (part === "files") {
    database.prepare("UPDATE code_changes SET files_status = ? WHERE id = ?").run(status, changeId)
    return Number(
      database.prepare("DELETE FROM code_change_files WHERE change_id = ? AND read_at < ?").run(changeId, started)
        .changes,
    )
  }
  if (part === "revisions") {
    database.prepare("UPDATE code_changes SET revisions_status = ? WHERE id = ?").run(status, changeId)
    return Number(
      database.prepare("DELETE FROM code_change_revisions WHERE change_id = ? AND read_at < ?").run(changeId, started)
        .changes,
    )
  }
  const sql =
    part === "reviews"
      ? "UPDATE code_reviews SET deleted_at = ? WHERE change_id = ? AND seen_at < ? AND deleted_at IS NULL"
      : "UPDATE code_comments SET deleted_at = ? WHERE commentable_type = 'code_change' AND commentable_id = ? " +
        "AND seen_at < ? AND deleted_at IS NULL"
  return Number(database.prepare(sql).run(now, changeId, started).changes)
}

/**
 * One page of a revision's files from the provider: pages only append, since a revision's files never change, and
 * the last one sets `files_status` and ends the task.
 */
export const saveQueuedFiles = (
  database: CacheDatabase,
  accountId: number,
  queued: CodeQueued,
  files: readonly CodeFile[],
  { next, truncated = false }: { next?: string; truncated?: boolean },
  now: number,
): number => {
  const revision = database
    .prepare(
      "SELECT v.id, v.repository_id, v.committed_at, v.author_identity_id FROM code_revisions v " +
        "JOIN code_repositories r ON r.id = v.repository_id WHERE v.account_id = ? AND r.external_id = ? " +
        "AND v.external_id = ?",
    )
    .get(accountId, queued.repository, queued.externalId) as
    | { id: number; repository_id: number; committed_at: number; author_identity_id: number | null }
    | undefined
  if (!revision) {
    dropQueued(database, accountId, queued.id)
    return 0
  }
  const from = Number(
    database.prepare("SELECT count(*) AS n FROM code_revision_files WHERE revision_id = ?").get(revision.id)?.n,
  )
  for (const [index, file] of files.entries()) {
    checkCodeRecord("files", file)
    database
      .prepare(
        "INSERT OR REPLACE INTO code_revision_files (revision_id, position, repository_id, path, old_path, status, " +
          "additions, deletions, committed_at, author_identity_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        revision.id,
        from + index,
        revision.repository_id,
        file.path,
        file.oldPath ?? null,
        file.status,
        file.additions ?? null,
        file.deletions ?? null,
        revision.committed_at,
        revision.author_identity_id,
      )
  }
  if (next !== undefined) {
    database.prepare("UPDATE code_sync_queue SET page = ? WHERE id = ?").run(next, queued.id)
    return files.length
  }
  database
    .prepare(
      "UPDATE code_revisions SET files_status = ?, files_source = 'provider', files_queued = 0, " +
        "files_count = coalesce(files_count, ?), updated_at = ? WHERE id = ?",
    )
    .run(truncated ? "truncated" : "complete", from + files.length, now, revision.id)
  dropQueued(database, accountId, queued.id)
  return files.length
}

const scoped = (database: CacheDatabase, accountId: number, stream: CodeStream, repository: string | null) => {
  if (stream === "repositories" || stream === "relations") return accountId
  const row = database
    .prepare("SELECT id FROM code_repositories WHERE account_id = ? AND external_id = ?")
    .get(accountId, repository)
  return row ? Number(row.id) : undefined
}

/** The streams with a deletion pass: revisions never leave the host, a change's reviews go with its full read. */
const PASSED: readonly CodeStream[] = ["repositories", "refs", "changes", "comments", "releases"]
const passed = (stream: CodeStream) => {
  if (!PASSED.includes(stream)) throw new CliError("validation_error", `${stream} have no deletion pass`)
}

/** One page of a deletion pass: the rows the provider listed are seen now. */
export const markListed = (
  database: CacheDatabase,
  accountId: number,
  stream: CodeStream,
  repository: string | null,
  ids: readonly string[],
  now: number,
) => {
  passed(stream)
  const scope = scoped(database, accountId, stream, repository)
  if (scope === undefined || ids.length === 0) return 0
  const mark = database.prepare(
    `UPDATE ${CODE_TABLES[stream]} SET seen_at = ? WHERE ${scopeWhere(stream)} AND external_id = ?`,
  )
  let marked = 0
  for (const id of ids) marked += Number(mark.run(now, scope, id).changes)
  return marked
}

/**
 * The end of a pass over one repository: its live rows the pass did not see are deleted at the source. A deleted ref
 * ends its head. A dry run counts them and writes nothing.
 */
export const sweepUnlisted = (
  database: CacheDatabase,
  accountId: number,
  stream: CodeStream,
  repository: string | null,
  started: number,
  now: number,
  dryRun = false,
): number => {
  passed(stream)
  const scope = scoped(database, accountId, stream, repository)
  if (scope === undefined) return 0
  const where = `${scopeWhere(stream)} AND deleted_at IS NULL AND seen_at < ?`
  const table = CODE_TABLES[stream]
  if (dryRun)
    return Number(database.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get(scope, started)?.n)
  if (stream === "refs")
    database
      .prepare(
        `UPDATE code_ref_heads SET ended_at = ? WHERE ended_at IS NULL AND ref_id IN (SELECT id FROM code_refs WHERE ${where})`,
      )
      .run(now, scope, started)
  return Number(database.prepare(`UPDATE ${table} SET deleted_at = ? WHERE ${where}`).run(now, scope, started).changes)
}

/** Live rows of a stream in one repository (the account's, for repositories): the guard against a short list. */
export const countLive = (
  database: CacheDatabase,
  accountId: number,
  stream: CodeStream,
  repository: string | null,
) => {
  const scope = scoped(database, accountId, stream, repository)
  if (scope === undefined) return 0
  const table = CODE_TABLES[stream]
  return Number(
    database.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${scopeWhere(stream)} AND deleted_at IS NULL`).get(scope)
      ?.n,
  )
}
