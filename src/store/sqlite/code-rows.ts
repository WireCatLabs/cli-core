import { CliError } from "@wirecat/cli-base"
import {
  type CodeActor,
  type CodePart,
  type CodeStream,
  forbiddenCodeField,
  unknownCodeField,
} from "../../domain/code.js"
import type { CacheDatabase, SqlValue } from "../driver.js"
import { fold } from "../normalize.js"

export type Values = Record<string, SqlValue | boolean | undefined>

const sqlValue = (value: SqlValue | boolean): SqlValue => (typeof value === "boolean" ? Number(value) : value)

const BOOKKEEPING = ["created_at", "updated_at", "seen_at", "read_at"]
/**
 * Stamps of when a read last saw the row: they move on every read, never back (a part resumed from an earlier round
 * must not undo a later pass's mark), and a row read as it was stored is not changed.
 */
const STAMPS = ["seen_at", "read_at"]

/**
 * Inserts a row or updates the one its key names, and answers its rowid and whether anything changed. A value left
 * `undefined` keeps what is stored, and `null` clears it; `insertOnly` values are written only by an insert, for a
 * column whose sources this read did not all give. A row read again as it was stored is not changed, so a second sync
 * of the same page saves nothing; its `seen_at` and `read_at` still move. `revive`: a row listed again is no longer
 * deleted.
 */
export const upsertRow = (
  database: CacheDatabase,
  table: string,
  key: readonly string[],
  values: Values,
  { insertOnly = {}, revive = false }: { insertOnly?: Values; revive?: boolean } = {},
): { id: number; changed: boolean } => {
  const defined = (entries: [string, SqlValue | boolean | undefined][]) =>
    entries.filter((entry): entry is [string, SqlValue | boolean] => entry[1] !== undefined)
  const given = defined(Object.entries(values))
  const inserted = [...given, ...defined(Object.entries(insertOnly)).filter(([column]) => values[column] === undefined)]
  const compared = given.filter(([column]) => !key.includes(column) && !BOOKKEEPING.includes(column))
  const stamps = given.filter(([column]) => STAMPS.includes(column))
  const differs = [
    ...compared.map(([column]) => `${column} IS NOT excluded.${column}`),
    ...(revive ? ["deleted_at IS NOT NULL"] : []),
  ]
  const set = [
    ...compared.map(([column]) => `${column} = excluded.${column}`),
    ...(revive ? ["deleted_at = NULL"] : []),
    ...given.filter(([column]) => column === "updated_at").map(([c]) => `${c} = excluded.${c}`),
    ...stamps.map(([c]) => `${c} = max(coalesce(${c}, excluded.${c}), excluded.${c})`),
  ]
  const sql =
    `INSERT INTO ${table} (${inserted.map(([column]) => column).join(", ")}) ` +
    `VALUES (${inserted.map(() => "?").join(", ")}) ON CONFLICT (${key.join(", ")}) ` +
    (differs.length > 0 ? `DO UPDATE SET ${set.join(", ")} WHERE ${differs.join(" OR ")} ` : "DO NOTHING ") +
    "RETURNING rowid AS id"
  const row = database.prepare(sql).get(...inserted.map(([, value]) => sqlValue(value)))
  if (row) return { id: Number(row.id), changed: true }
  const where = key.map((column) => `${column} = ?`).join(" AND ")
  const found = database
    .prepare(`SELECT rowid AS id FROM ${table} WHERE ${where}`)
    .get(...key.map((column) => sqlValue(values[column] as SqlValue | boolean)))
  const id = Number(found?.id)
  for (const [column, value] of stamps)
    database
      .prepare(`UPDATE ${table} SET ${column} = max(coalesce(${column}, ?), ?) WHERE rowid = ?`)
      .run(sqlValue(value), sqlValue(value), id)
  return { id, changed: false }
}

/**
 * A record of one stream as the domain types say, or a `validation_error` naming the key no type holds, or the key at
 * any depth that holds code, which is never stored: the store's own refusal, whatever filter an adapter forgot.
 */
export const checkCodeRecord = (kind: CodeStream | "files" | "changeRevisions", record: object) => {
  const forbidden = forbiddenCodeField(record)
  if (forbidden)
    throw new CliError("validation_error", `${kind}: ${forbidden} holds code, which the store never keeps`, {
      reason: "code.forbidden-field",
    })
  const extra = unknownCodeField(kind, record)
  if (extra)
    throw new CliError("validation_error", `${kind}: ${extra} is not a field of the code domain`, {
      reason: "code.unknown-field",
    })
}

/** An actor's own id: the provider's, or for a commit signature its e-mail, else its name. */
const identityKey = (actor: CodeActor) =>
  actor.externalId ??
  (actor.email ? `email:${actor.email.toLowerCase()}` : actor.name ? `name:${actor.name}` : undefined)

/** The identity row of an actor, made on first sight; `null` for no actor, `undefined` when the read left it out. */
export const identityOf = (
  database: CacheDatabase,
  accountId: number,
  actor: CodeActor | null | undefined,
  now: number,
): number | null | undefined => {
  if (actor === undefined) return undefined
  const key = actor === null ? undefined : identityKey(actor)
  if (actor === null || key === undefined) return null
  const signature = actor.externalId === undefined
  const saved = upsertRow(
    database,
    "code_identities",
    ["account_id", "external_id"],
    {
      account_id: accountId,
      external_id: key,
      kind: actor.kind ?? (actor.externalId ? "user" : "signature"),
      login: actor.login,
      login_folded: actor.login === undefined ? undefined : actor.login === null ? null : fold(actor.login),
      // One e-mail signs commits under several names; the first is kept so the row does not flip between them.
      name: signature ? undefined : actor.name,
      email: actor.email,
      seen_at: now,
      updated_at: now,
    },
    { insertOnly: { created_at: now, ...(signature ? { name: actor.name } : {}) } },
  )
  resolveRelations(database, accountId, "code_identity", key, saved.id)
  return saved.id
}

/** Fills `to_id` on the relations that named a row before it was stored (`code_relations_unresolved`). */
export const resolveRelations = (database: CacheDatabase, accountId: number, type: string, ref: string, id: number) =>
  database
    .prepare(
      "UPDATE code_relations SET to_id = ? WHERE account_id = ? AND to_type = ? AND target_external_ref = ? " +
        "AND to_id IS NULL",
    )
    .run(id, accountId, type, ref)

/** The stored repository a scoped read wrote into; the engine saves repositories first. */
export const repositoryRowOf = (database: CacheDatabase, accountId: number, repository: string | null) => {
  if (repository === null)
    throw new CliError("validation_error", "this stream is saved one repository at a time", {
      reason: "code.repository-required",
    })
  const row = database
    .prepare("SELECT id, vcs FROM code_repositories WHERE account_id = ? AND external_id = ?")
    .get(accountId, repository)
  if (!row)
    throw new CliError("validation_error", `no repository ${repository} is stored for this account`, {
      reason: "code.reference",
    })
  return { id: Number(row.id), vcs: String(row.vcs) }
}

export const CODE_TABLES: Record<CodeStream, string> = {
  repositories: "code_repositories",
  refs: "code_refs",
  revisions: "code_revisions",
  changes: "code_changes",
  reviews: "code_reviews",
  comments: "code_comments",
  releases: "code_releases",
  relations: "code_relations",
}

/**
 * Each stream's rows of one repository: reviews reach theirs through their change, relations through the account (they
 * are saved with their repository's page, but have no repository column). Comments are one kind at a time, since each
 * kind is its own id space and its own pass.
 */
export const scopeWhere = (stream: CodeStream, kind?: string): string =>
  stream === "repositories" || stream === "relations"
    ? "account_id = ?"
    : stream === "reviews"
      ? "change_id IN (SELECT id FROM code_changes WHERE repository_id = ?)"
      : kind === undefined
        ? "repository_id = ?"
        : "repository_id = ? AND kind = ?"

export type CodeTask = "change" | "reviews" | "walk" | "files"

export const PRIORITY: Record<CodeTask, number> = { change: 0, reviews: 1, walk: 2, files: 3 }
/** The parts a task reads, in order: reviews before comments, so a line comment finds its review stored. */
export const PARTS: Partial<Record<CodeTask, readonly CodePart[]>> = {
  change: ["files", "revisions", "reviews", "comments"],
  reviews: ["reviews", "comments"],
}
const MAX_RESETS = 3

/**
 * Queues a task, or touches the one waiting. A change read again while its task waits starts over from its first
 * part, since its earlier pages may be stale, at most `MAX_RESETS` times; after that it keeps its place and finishes.
 */
export const queueTask = (
  database: CacheDatabase,
  accountId: number,
  repositoryId: number,
  { task, externalId, orderAt }: { task: CodeTask; externalId: string; orderAt?: number },
  now: number,
) => {
  const waiting = database
    .prepare(
      "SELECT id, part, page, resets FROM code_sync_queue WHERE account_id = ? AND repository_id = ? AND task = ? " +
        "AND external_id = ?",
    )
    .get(accountId, repositoryId, task, externalId)
  if (!waiting) {
    database
      .prepare(
        "INSERT INTO code_sync_queue (account_id, repository_id, task, external_id, priority, order_at, queued_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(accountId, repositoryId, task, externalId, PRIORITY[task], orderAt ?? null, now)
    return
  }
  const started = waiting.part !== null || waiting.page !== null
  if (task === "change" && started && Number(waiting.resets) < MAX_RESETS)
    database
      .prepare(
        "UPDATE code_sync_queue SET part = NULL, page = NULL, part_started_at = NULL, error = NULL, resets = resets + 1 " +
          "WHERE id = ?",
      )
      .run(Number(waiting.id))
}

/** Ends a task; a revision whose files task ends unread may be queued again. */
export const dropQueued = (database: CacheDatabase, accountId: number, id: number) => {
  database
    .prepare(
      "UPDATE code_revisions SET files_queued = 0 WHERE files_queued = 1 AND id IN (SELECT v.id FROM code_sync_queue q " +
        "JOIN code_revisions v ON v.repository_id = q.repository_id AND v.external_id = q.external_id " +
        "WHERE q.id = ? AND q.account_id = ? AND q.task = 'files')",
    )
    .run(id, accountId)
  database.prepare("DELETE FROM code_sync_queue WHERE id = ? AND account_id = ?").run(id, accountId)
}
