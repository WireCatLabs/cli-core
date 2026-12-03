import { CliError } from "@wirecat/cli-base"
import type { CacheDatabase } from "../driver.js"
import { pointerPairs } from "./entity-types.js"
import type { StoreContext } from "./open.js"

export const ORGANIZATION_MERGE_KIND = "organization_merge"

export type OrganizationMergeMethod = "domain" | "tax-id" | "registration" | "name+person" | "name+phone" | "owner"

export interface OrganizationMerge {
  /** The organization that stayed. */
  organization: string
  /** The organization merged into it; `organizations unmerge` takes this ref. */
  merged: string
  mergedName: string
  method: OrganizationMergeMethod
  reason: string
  evidence: unknown
  author: string
  at: string
  undoneAt: string | null
}

interface Own {
  own?: unknown
  own_by?: unknown
}

interface Moved {
  rows: Record<string, number[]>
  /** The kept organization's own mark before the merge, when the merge made it own. */
  own?: Own | null
}

const MERGES = "organization_merges"

const metadataOf = (database: CacheDatabase, id: number): Own & Record<string, unknown> =>
  JSON.parse(String(database.prepare("SELECT metadata FROM organizations WHERE id = ?").get(id)?.metadata ?? "{}"))

const live = (database: CacheDatabase, id: number): { id: number; name: string } => {
  const row = database.prepare("SELECT id, name FROM organizations WHERE id = ? AND deleted_at IS NULL").get(id)
  if (!row) throw new CliError("not_found", `no organization:${id} in the store`, { reason: "organization.not-found" })
  return { id: Number(row.id), name: String(row.name) }
}

const withoutRowid = (database: CacheDatabase): Set<string> =>
  new Set(
    database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE '%WITHOUT ROWID%'")
      .all()
      .map((row) => String(row.name)),
  )

/** Every column that names an organization: foreign keys and `<pointer>_type = 'organization'` pairs. */
export const columnsNaming = (
  database: CacheDatabase,
): { key: string; table: string; column: string; when: string }[] => {
  const skip = withoutRowid(database)
  skip.add(MERGES)
  const keys = database
    .prepare(
      `SELECT m.name AS tbl, f."from" AS col FROM sqlite_master m JOIN pragma_foreign_key_list(m.name) f
        WHERE m.type = 'table' AND f."table" = 'organizations'`,
    )
    .all()
    .map((row) => ({ table: String(row.tbl), column: String(row.col), when: "" }))
  const pointers = pointerPairs(database).map(({ table, pointer }) => ({
    table,
    column: `${pointer}_id`,
    when: ` AND "${pointer}_type" = 'organization'`,
  }))
  return [...keys, ...pointers]
    .filter(({ table }) => !skip.has(table))
    .map((one) => ({ ...one, key: `${one.table}.${one.column}` }))
}

/**
 * Moves every row naming `from` to `to`, row by row as `UPDATE OR IGNORE`: a row the other side already has (a person
 * `member-of` both, an identity both hold) stays where it is, with the organization that is then deleted.
 */
type Columns = ReturnType<typeof columnsNaming>

const move = (
  database: CacheDatabase,
  from: number,
  to: number,
  only?: Record<string, number[]>,
  columns: Columns = columnsNaming(database),
) => {
  const moved: Record<string, number[]> = {}
  for (const { key, table, column, when } of columns) {
    const wanted = only?.[key]
    if (only !== undefined && !wanted?.length) continue
    const among = wanted === undefined ? "" : " AND rowid IN (SELECT value FROM json_each(?))"
    const params = wanted === undefined ? [from] : [from, JSON.stringify(wanted)]
    const ids = database
      .prepare(`SELECT rowid AS id FROM "${table}" WHERE "${column}" = ?${when}${among}`)
      .all(...params)
      .map((row) => Number(row.id))
    if (ids.length === 0) continue
    const list = JSON.stringify(ids)
    database
      .prepare(`UPDATE OR IGNORE "${table}" SET "${column}" = ? WHERE rowid IN (SELECT value FROM json_each(?))`)
      .run(to, list)
    const done = database
      .prepare(
        `SELECT rowid AS id FROM "${table}" WHERE "${column}" = ?${when} AND rowid IN (SELECT value FROM json_each(?))`,
      )
      .all(to, list)
      .map((row) => Number(row.id))
    if (done.length) moved[key] = done
  }
  return moved
}

/**
 * Merges `other` into `keep`: every row naming `other` moves, `other` is kept deleted, and an own mark comes along (the
 * owner's beats a CRM's). Recorded in `organization_merges`, so `undoOrganizationMerge` puts back exactly what moved.
 * The caller holds the write lock.
 */
export const mergeOrganizationInto = (
  { database, now }: Pick<StoreContext, "database" | "now">,
  keep: number,
  other: number,
  how: { method: OrganizationMergeMethod; reason: string; evidence?: unknown; author: string },
  columns?: Columns,
): OrganizationMerge => {
  if (keep === other)
    throw new CliError("validation_error", `organization:${keep} cannot be merged into itself`, {
      reason: "organization.merge-same",
    })
  const kept = live(database, keep)
  const gone = live(database, other)
  const at = now()
  const before = metadataOf(database, keep)
  const theirs = metadataOf(database, other)
  const takesOwn =
    theirs.own === true && (before.own !== true || (theirs.own_by === "owner" && before.own_by !== "owner"))
  const moved: Moved = { rows: move(database, other, keep, undefined, columns) }
  if (takesOwn) {
    moved.own = { own: before.own ?? null, own_by: before.own_by ?? null }
    database
      .prepare(
        "UPDATE organizations SET metadata = json_set(coalesce(metadata, '{}'), '$.own', json('true'), '$.own_by', ?), " +
          "updated_at = ? WHERE id = ?",
      )
      .run(String(theirs.own_by ?? "crm"), at, keep)
  }
  database.prepare("UPDATE organizations SET deleted_at = ?, updated_at = ? WHERE id = ?").run(at, at, other)
  database
    .prepare(
      `INSERT INTO ${MERGES} (organization_id, merged_id, method, reason, evidence, moved, author, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      keep,
      other,
      how.method,
      how.reason,
      how.evidence === undefined ? null : JSON.stringify(how.evidence),
      JSON.stringify(moved),
      how.author,
      at,
      at,
    )
  return {
    organization: `organization:${kept.id}`,
    merged: `organization:${gone.id}`,
    mergedName: gone.name,
    method: how.method,
    reason: how.reason,
    evidence: how.evidence ?? null,
    author: how.author,
    at: new Date(at).toISOString(),
    undoneAt: null,
  }
}

const mergeOf = (row: Record<string, unknown>): OrganizationMerge => ({
  organization: `organization:${row.organization_id}`,
  merged: `organization:${row.merged_id}`,
  mergedName: String(row.merged_name ?? ""),
  method: row.method as OrganizationMergeMethod,
  reason: String(row.reason),
  evidence: row.evidence == null ? null : JSON.parse(String(row.evidence)),
  author: String(row.author),
  at: new Date(Number(row.created_at)).toISOString(),
  undoneAt: row.undone_at == null ? null : new Date(Number(row.undone_at)).toISOString(),
})

const SELECT = `SELECT m.*, o.name AS merged_name FROM ${MERGES} m JOIN organizations o ON o.id = m.merged_id`

/**
 * Takes a merge back: the rows it moved and still on the kept organization go back, the merged organization lives
 * again, an own mark the merge brought goes, and the pair is apart from then on. Refused while the kept organization
 * is itself merged into another: that newer merge is undone first. The caller holds the write lock.
 */
export const undoOrganizationMerge = (
  { database, now }: Pick<StoreContext, "database" | "now">,
  merged: number,
  by: string,
): OrganizationMerge => {
  const row = database
    .prepare(`${SELECT} WHERE m.merged_id = ? AND m.undone_at IS NULL ORDER BY m.id DESC LIMIT 1`)
    .get(merged)
  if (!row)
    throw new CliError("not_found", `organization:${merged} was not merged into another organization`, {
      reason: "organization.not-merged",
    })
  const keep = Number(row.organization_id)
  const newer = database
    .prepare(`SELECT organization_id FROM ${MERGES} WHERE merged_id = ? AND undone_at IS NULL ORDER BY id DESC LIMIT 1`)
    .get(keep)
  if (newer)
    throw new CliError(
      "validation_error",
      `organization:${keep} was merged into organization:${newer.organization_id} since; undo that merge first`,
      { reason: "organization.merge-newer", organization: `organization:${keep}` },
    )
  const at = now()
  const moved = JSON.parse(String(row.moved)) as Moved
  move(database, keep, merged, moved.rows)
  if (moved.own !== undefined) {
    const current = metadataOf(database, keep)
    const brought = metadataOf(database, merged)
    if (current.own_by === brought.own_by) {
      const back =
        moved.own?.own == null
          ? "json_remove(coalesce(metadata, '{}'), '$.own', '$.own_by')"
          : "json_set(coalesce(metadata, '{}'), '$.own', json(?), '$.own_by', ?)"
      const params = moved.own?.own == null ? [] : [JSON.stringify(moved.own.own), String(moved.own.own_by ?? "crm")]
      database
        .prepare(`UPDATE organizations SET metadata = ${back}, updated_at = ? WHERE id = ?`)
        .run(...params, at, keep)
    }
  }
  database.prepare("UPDATE organizations SET deleted_at = NULL, updated_at = ? WHERE id = ?").run(at, merged)
  database
    .prepare(`UPDATE ${MERGES} SET undone_at = ?, undone_by = ?, updated_at = ? WHERE id = ?`)
    .run(at, by, at, Number(row.id))
  return { ...mergeOf(row), undoneAt: new Date(at).toISOString() }
}

/** The merges into an organization and the one that took it, newest first, undone ones too. */
export const organizationMerges = (database: CacheDatabase, id: number): OrganizationMerge[] =>
  database
    .prepare(`${SELECT} WHERE m.organization_id = ? OR m.merged_id = ? ORDER BY m.id DESC`)
    .all(id, id)
    .map(mergeOf)

/**
 * Pairs the owner told apart: a merge he undid, or a merge proposal he rejected. No rule merges or proposes them again.
 */
export const apartPairs = (database: CacheDatabase): Set<string> => {
  const pairs = new Set<string>()
  for (const row of database
    .prepare(`SELECT organization_id AS a, merged_id AS b FROM ${MERGES} WHERE undone_at IS NOT NULL`)
    .all())
    pairs.add(pairKey(Number(row.a), Number(row.b)))
  for (const row of database
    .prepare(
      "SELECT json_extract(payload, '$.organizations[0]') AS a, json_extract(payload, '$.organizations[1]') AS b " +
        `FROM proposed_actions WHERE kind = '${ORGANIZATION_MERGE_KIND}' AND status = 'rejected'`,
    )
    .all())
    pairs.add(pairKey(Number(row.a), Number(row.b)))
  return pairs
}

export const pairKey = (a: number, b: number): string => (a < b ? `${a}-${b}` : `${b}-${a}`)
