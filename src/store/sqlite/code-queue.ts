import { CliError } from "@wirecat/cli-base"
import type {
  CodeChange,
  CodeChangeRevision,
  CodeFile,
  CodePart,
  CodePartRecords,
  CodeStream,
} from "../../domain/code.js"
import type { CacheDatabase } from "../driver.js"
import {
  CODE_TABLES,
  type CodeTask,
  checkCodeRecord,
  dropQueued,
  PARTS,
  PRIORITY,
  scopeWhere,
  upsertRow,
} from "./code-rows.js"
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
  /** Why its last read failed, while it waits to be read again. */
  error?: string
}

/**
 * The task to read next across every repository of the account: the lowest priority, then files newest first by
 * their revision's time, then the oldest queued (`code_sync_queue_next`), so no repository waits behind another's.
 */
export const NEXT_QUEUED =
  "SELECT q.id, q.task, q.external_id, q.part, q.page, q.attempts, q.error, r.external_id AS repository " +
  "FROM code_sync_queue q JOIN code_repositories r ON r.id = q.repository_id " +
  "WHERE q.account_id = ? AND q.given_up_at IS NULL AND q.priority <= ? " +
  "AND q.id NOT IN (SELECT value FROM json_each(?)) AND r.status = 'active' AND r.deleted_at IS NULL " +
  "ORDER BY q.priority, q.order_at DESC, q.id LIMIT 1"

/** Which tasks the drain may take: up to a task's priority, and none of those this run already failed on. */
export interface CodeQueueFilter {
  upTo?: CodeTask
  skip?: readonly number[]
}

export const nextQueued = (
  database: CacheDatabase,
  accountId: number,
  { upTo = "files", skip = [] }: CodeQueueFilter = {},
): CodeQueued | undefined => {
  const row = database.prepare(NEXT_QUEUED).get(accountId, PRIORITY[upTo], JSON.stringify(skip))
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
    ...(row.error === null ? {} : { error: String(row.error) }),
  }
}

/** A read that failed counts an attempt; at the third the task is given up until a rescan clears it. */
export const failQueued = (database: CacheDatabase, accountId: number, id: number, error: string, now: number) =>
  database
    .prepare(
      "UPDATE code_sync_queue SET attempts = attempts + 1, " +
        "error = CASE WHEN error LIKE 'part refused: %' THEN error ELSE ? END, " +
        "given_up_at = CASE WHEN attempts + 1 >= ? THEN ? END WHERE id = ? AND account_id = ?",
    )
    .run(error, MAX_ATTEMPTS, now, id, accountId)

const changeRowOf = (database: CacheDatabase, accountId: number, externalId: string) =>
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
  const task = taskOf(database, accountId, queued.id)
  const parts = PARTS[task.task]
  if (!parts) throw new CliError("validation_error", `a ${task.task} task has no parts`, { reason: "code.queue" })
  const part = (task.part ?? parts[0]) as P
  if (part !== queued.part || task.page !== (queued.page ?? null))
    throw new CliError("validation_error", "the task moved on since it was read; read it again", {
      reason: "code.queue",
    })
  const change = changeRowOf(database, accountId, task.external_id)
  if (!change) {
    dropQueued(database, accountId, queued.id)
    return 0
  }
  const started = task.part_started_at ?? now
  const before = (table: string) =>
    Number(
      database
        .prepare(`SELECT count(*) AS n FROM ${table} WHERE change_id = ? AND read_at >= ?`)
        .get(change.id, started)?.n,
    )
  const from = part === "files" ? before("code_change_files") : 0
  let changed = 0
  for (const [index, item] of (items ?? []).entries()) {
    if (part === "files") {
      const file = item as CodeFile
      checkCodeRecord("files", file)
      changed += Number(
        upsertRow(database, "code_change_files", ["change_id", "path"], {
          change_id: change.id,
          path: file.path,
          position: from + index,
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
    if (part === "reviews" || part === "comments") checkCodeRecord(part, item)
    if (part === "reviews")
      changed += Number(saveReview(database, accountId, item as CodePartRecords["reviews"], started, now))
    if (part === "comments")
      changed += Number(
        saveComment(database, accountId, change.repository_id, item as CodePartRecords["comments"], started, now)
          .changed,
      )
  }
  // A refused part is noted on the task, so its end does not stamp the change as read in full.
  database
    .prepare(
      "UPDATE code_sync_queue SET attempts = 0, error = CASE WHEN ? THEN ? WHEN error LIKE 'part refused: %' THEN error END " +
        "WHERE id = ? AND account_id = ?",
    )
    .run(Number(items === undefined), `part refused: ${part}`, queued.id, accountId)
  if (next !== undefined) {
    database
      .prepare("UPDATE code_sync_queue SET page = ?, part_started_at = ? WHERE id = ? AND account_id = ?")
      .run(next, started, queued.id, accountId)
    return changed
  }
  if (items !== undefined) changed += endPart(database, change.id, part, started, truncated, now)
  const following = parts[parts.indexOf(part) + 1]
  if (following) {
    database
      .prepare(
        "UPDATE code_sync_queue SET part = ?, page = NULL, part_started_at = NULL WHERE id = ? AND account_id = ?",
      )
      .run(following, queued.id, accountId)
    return changed
  }
  const refused = taskOf(database, accountId, queued.id).error?.startsWith("part refused: ") ?? false
  dropQueued(database, accountId, queued.id)
  if (!refused)
    database
      .prepare(
        "UPDATE code_changes SET reviews_read_at = ?, read_at = CASE WHEN ? THEN ? ELSE read_at END WHERE id = ?",
      )
      .run(now, Number(task.task === "change"), now, change.id)
  return changed
}

/**
 * The parts a page of change cards brought along, saved as the change's own queued read would save them: only for a
 * task that this page queued or reset (nothing read of it yet), part by part in the task's order up to the first one
 * left out, which the drain then reads through `part`. The last part ends the task.
 */
export const saveGivenParts = (
  database: CacheDatabase,
  accountId: number,
  repository: string,
  changes: readonly CodeChange[],
  now: number,
): number => {
  let changed = 0
  for (const change of changes) {
    if (!change.parts) continue
    const waiting = database
      .prepare(
        "SELECT q.id, q.attempts FROM code_sync_queue q JOIN code_repositories r ON r.id = q.repository_id " +
          "WHERE q.account_id = ? AND r.external_id = ? AND q.task = 'change' AND q.external_id = ? " +
          "AND q.part IS NULL AND q.page IS NULL",
      )
      .get(accountId, repository, change.externalId)
    if (!waiting) continue
    for (const part of PARTS.change ?? []) {
      const items = change.parts[part]
      if (items === undefined) break
      const queued: CodeQueued = {
        id: Number(waiting.id),
        repository,
        task: "change",
        externalId: change.externalId,
        part,
        attempts: Number(waiting.attempts),
      }
      changed += saveQueuedPart(database, accountId, queued, items, {}, now)
    }
  }
  return changed
}

/**
 * A queued files read of a revision that a stored change lists or merged as: dropped unread, for a source whose
 * `revisionFiles` is `outside-changes`. Answers whether it was dropped.
 */
export const dropCoveredFiles = (database: CacheDatabase, accountId: number, queued: CodeQueued): boolean => {
  if (queued.task !== "files") return false
  const covered = database
    .prepare(
      "SELECT 1 FROM code_repositories r WHERE r.account_id = ? AND r.external_id = ? AND (" +
        "EXISTS (SELECT 1 FROM code_change_revisions v WHERE v.repository_id = r.id AND v.revision_external_id = ?) " +
        "OR EXISTS (SELECT 1 FROM code_changes c WHERE c.repository_id = r.id AND c.merge_revision_external_id = ? " +
        "AND c.deleted_at IS NULL))",
    )
    .get(accountId, queued.repository, queued.externalId, queued.externalId)
  if (!covered) return false
  dropQueued(database, accountId, queued.id)
  return true
}

/** The stored task: the caller's copy may be from before a reset. */
const taskOf = (database: CacheDatabase, accountId: number, id: number) => {
  const row = database
    .prepare(
      "SELECT task, external_id, part, page, part_started_at, error FROM code_sync_queue WHERE id = ? AND account_id = ?",
    )
    .get(id, accountId)
  if (!row) throw new CliError("validation_error", `no queued task ${id} for this account`, { reason: "code.queue" })
  return {
    task: String(row.task) as CodeTask,
    external_id: String(row.external_id),
    part: row.part === null ? undefined : (String(row.part) as CodePart),
    page: row.page === null ? null : String(row.page),
    part_started_at: row.part_started_at === null ? undefined : Number(row.part_started_at),
    error: row.error === null ? undefined : String(row.error),
  }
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
 * One page of a revision's files from the provider: later pages append, since a revision's files never change, and
 * the last one sets `files_status` and ends the task. Answers how many files it wrote.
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
      "SELECT v.id, v.repository_id, v.committed_at, v.author_identity_id, v.files_status FROM code_revisions v " +
        "JOIN code_repositories r ON r.id = v.repository_id WHERE v.account_id = ? AND r.external_id = ? " +
        "AND v.external_id = ?",
    )
    .get(accountId, queued.repository, queued.externalId) as
    | {
        id: number
        repository_id: number
        committed_at: number
        author_identity_id: number | null
        files_status: string
      }
    | undefined
  if (!revision) {
    dropQueued(database, accountId, queued.id)
    return 0
  }
  const task = taskOf(database, accountId, queued.id)
  if (task.page !== (queued.page ?? null))
    throw new CliError("validation_error", "the task moved on since it was read; read it again", {
      reason: "code.queue",
    })
  if (task.page === null) {
    // Files a clone or an earlier read already gave stay; rows a stopped read left are read again from the start.
    if (revision.files_status !== "none") {
      dropQueued(database, accountId, queued.id)
      return 0
    }
    database.prepare("DELETE FROM code_revision_files WHERE revision_id = ?").run(revision.id)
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
    database
      .prepare("UPDATE code_sync_queue SET page = ?, attempts = 0 WHERE id = ? AND account_id = ?")
      .run(next, queued.id, accountId)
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
const passed = (stream: CodeStream, kind: string | undefined) => {
  if (!PASSED.includes(stream))
    throw new CliError("validation_error", `${stream} have no deletion pass`, { reason: "code.queue" })
  if ((stream === "comments") !== (kind !== undefined))
    throw new CliError("validation_error", "a comments pass, and only it, lists one kind at a time", {
      reason: "code.queue",
    })
}

/** One page of a deletion pass: the rows the provider listed are seen now, and live again if a pass had missed them. */
export const markListed = (
  database: CacheDatabase,
  accountId: number,
  stream: CodeStream,
  repository: string | null,
  ids: readonly string[],
  now: number,
  kind?: string,
) => {
  passed(stream, kind)
  const scope = scoped(database, accountId, stream, repository)
  if (scope === undefined || ids.length === 0) return 0
  // A repository listed again is readable again; one the owner took out of scope stays out.
  const status =
    stream === "repositories" ? ", status = CASE status WHEN 'inaccessible' THEN 'active' ELSE status END" : ""
  const mark = database.prepare(
    `UPDATE ${CODE_TABLES[stream]} SET seen_at = ?, deleted_at = NULL${status} WHERE ${scopeWhere(stream, kind)} ` +
      "AND external_id = ?",
  )
  let marked = 0
  for (const id of ids) marked += Number(mark.run(now, scope, ...(kind === undefined ? [] : [kind]), id).changes)
  return marked
}

/**
 * The end of a pass over one repository: its live rows the pass did not see are deleted at the source. A deleted ref
 * ends its head. A repository is never marked deleted: GitHub answers 404 for a deleted one and for one the sign-in
 * lost alike, so an unlisted one is `inaccessible` and its rows stay as they are. A dry run counts them and writes
 * nothing.
 */
export const sweepUnlisted = (
  database: CacheDatabase,
  accountId: number,
  stream: CodeStream,
  repository: string | null,
  started: number,
  now: number,
  { dryRun = false, kind }: { dryRun?: boolean; kind?: string } = {},
): number => {
  passed(stream, kind)
  const scope = scoped(database, accountId, stream, repository)
  if (scope === undefined) return 0
  const lost = stream === "repositories" ? " AND status = 'active'" : ""
  const where = `${scopeWhere(stream, kind)} AND deleted_at IS NULL${lost} AND seen_at < ?`
  const params = [scope, ...(kind === undefined ? [] : [kind]), started]
  const table = CODE_TABLES[stream]
  if (dryRun) return Number(database.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get(...params)?.n)
  if (stream === "refs")
    database
      .prepare(
        `UPDATE code_ref_heads SET ended_at = ? WHERE ended_at IS NULL AND ref_id IN (SELECT id FROM code_refs WHERE ${where})`,
      )
      .run(now, ...params)
  if (stream === "repositories")
    return Number(
      database
        .prepare(`UPDATE ${table} SET status = 'inaccessible', status_changed_at = ?, updated_at = ? WHERE ${where}`)
        .run(now, now, ...params).changes,
    )
  return Number(database.prepare(`UPDATE ${table} SET deleted_at = ? WHERE ${where}`).run(now, ...params).changes)
}

/** The ids of live rows a pass that began at `started` has not listed yet, for a source to confirm one by one. */
export const unlistedIds = (
  database: CacheDatabase,
  accountId: number,
  stream: CodeStream,
  repository: string | null,
  started: number,
  { limit, kind }: { limit: number; kind?: string },
): string[] => {
  passed(stream, kind)
  const scope = scoped(database, accountId, stream, repository)
  if (scope === undefined) return []
  const lost = stream === "repositories" ? " AND status = 'active'" : ""
  return database
    .prepare(
      `SELECT external_id FROM ${CODE_TABLES[stream]} WHERE ${scopeWhere(stream, kind)} ` +
        `AND deleted_at IS NULL${lost} AND seen_at < ? ORDER BY id LIMIT ?`,
    )
    .all(scope, ...(kind === undefined ? [] : [kind]), started, limit)
    .map((row) => String(row.external_id))
}

/** Rows the source confirmed gone one by one: deleted, a repository `inaccessible`. */
export const markGone = (
  database: CacheDatabase,
  accountId: number,
  stream: CodeStream,
  repository: string | null,
  ids: readonly string[],
  now: number,
  kind?: string,
): number => {
  passed(stream, kind)
  const scope = scoped(database, accountId, stream, repository)
  if (scope === undefined) return 0
  const [set, stamps] =
    stream === "repositories"
      ? ["status = 'inaccessible', status_changed_at = ?, updated_at = ?", [now, now]]
      : ["deleted_at = ?", [now]]
  const where = `${scopeWhere(stream, kind)} AND deleted_at IS NULL AND external_id = ?`
  const statement = database.prepare(`UPDATE ${CODE_TABLES[stream]} SET ${set} WHERE ${where}`)
  let gone = 0
  for (const id of ids)
    gone += Number(statement.run(...stamps, scope, ...(kind === undefined ? [] : [kind]), id).changes)
  return gone
}

/** Live rows of a stream in one repository (the account's, for repositories): the guard against a short list. */
export const countLive = (
  database: CacheDatabase,
  accountId: number,
  stream: CodeStream,
  repository: string | null,
  kind?: string,
) => {
  const scope = scoped(database, accountId, stream, repository)
  if (scope === undefined) return 0
  const where = `${scopeWhere(stream, kind)} AND deleted_at IS NULL`
  return Number(
    database
      .prepare(`SELECT count(*) AS n FROM ${CODE_TABLES[stream]} WHERE ${where}`)
      .get(scope, ...(kind === undefined ? [] : [kind]))?.n,
  )
}
