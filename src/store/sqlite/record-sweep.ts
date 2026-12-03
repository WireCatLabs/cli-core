import { CliError } from "@wirecat/cli-base"
import type { EnvelopeSource } from "../../domain/records.js"
import type { StoreContext } from "./open.js"
import type { RunItem } from "./record-run.js"
import { read, write } from "./transaction.js"

/** What a complete run holds: every record of these types the source has for the account. */
export interface CompleteRun {
  /** The record types the source was read for: the account's records of any other type stay. */
  types: readonly string[]
  /** When the caller began to read the source, in ms: a record written since then is newer than its list, and stays. */
  since: number
  /** How many unlisted records of a held type may still be deleted: the caller's `sync --allow-deletions <count>`. */
  allowDeletions?: number
  /** How many rows the source gave and the caller could not read: with any, nothing is deleted. */
  unread?: number
}

/** A type that would lose more than this share of its records is held: a source that failed lists few. */
const MOST_UNLISTED = 0.5
/** Below this many stored records a type may lose any share of them, but never all to an empty list. */
const GUARDED_FROM = 10

const checked = (name: string, value: number) => {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new CliError("validation_error", `complete.${name} takes a whole number, 0 or more`)
  return value
}

/**
 * Deletes what a complete run did not list. Made before the run writes, so that what the run itself creates or brings
 * back does not count as stored and cannot hide a full replacement from the guard.
 */
export const recordSweepOver = ({ database }: StoreContext, source: EnvelopeSource, complete: CompleteRun) => {
  const since = checked("since", complete.since)
  const allowed = checked("allowDeletions", complete.allowDeletions ?? 0)
  const unread = checked("unread", complete.unread ?? 0)
  const stale =
    "FROM records r JOIN accounts a ON a.id = r.account_id WHERE a.provider = ? AND a.external_id = ? " +
    "AND r.type = ? AND r.deleted_at IS NULL AND r.updated_at < ?"
  const of = (type: string) => [source.provider, source.account, type, since] as const
  const count = (type: string, missing = "") =>
    Number(database.prepare(`SELECT count(*) AS n ${stale} ${missing}`).get(...of(type))?.n)
  const stored = read(database, () => new Map(complete.types.map((type) => [type, count(type)])))

  /** `table` names the run's TEMP table of listed records; `take` writes one chunk of items. */
  return (
    table: string,
    { refused, chunk, from, take }: { refused: number; chunk: number; from: number; take: (items: RunItem[]) => void },
  ): string[] => {
    const missing = `AND NOT EXISTS (SELECT 1 FROM temp.${table} run WHERE run.record_id = r.id)`
    const heldBy = (type: string, unlisted: number): string | undefined => {
      if (refused + unread > 0)
        return (
          `${refused + unread} records could not be read or were refused, so the ${unlisted} stored ${type} records ` +
          "this import did not list stay; none was marked deleted"
        )
      const listed = Number(
        database
          .prepare(
            `SELECT count(*) AS n FROM temp.${table} run JOIN records r ON r.id = run.record_id ` +
              "WHERE r.type = ? AND r.deleted_at IS NULL",
          )
          .get(type)?.n,
      )
      const before = stored.get(type) ?? 0
      const many = listed === 0 || (before >= GUARDED_FROM && unlisted > before * MOST_UNLISTED)
      if (!many || unlisted <= allowed) return undefined
      return (
        `${source.provider} listed ${listed} ${type} records, so ${unlisted} of the ${before} stored would be marked ` +
        `deleted; none was. Check the source, then run sync --allow-deletions ${unlisted} to let them through`
      )
    }
    const taken = database.prepare(`SELECT 1 FROM temp.${table} WHERE key = ?`)
    const keyOf = (type: string, externalId: string) => {
      let key = `unlisted:${type}:${externalId}`
      while (taken.get(key)) key = `unlisted:${key}`
      return key
    }
    const held: string[] = []
    let index = from
    for (const type of complete.types) {
      const unlisted = count(type, missing)
      if (unlisted === 0) continue
      const why = heldBy(type, unlisted)
      if (why !== undefined) {
        held.push(why)
        continue
      }
      const page = database.prepare(
        `SELECT r.id, r.external_id, r.revision ${stale} ${missing} AND r.id > ? ORDER BY r.id LIMIT ?`,
      )
      for (let after = 0, more = true; more; )
        // Read and deleted in one transaction, so that no other process's write comes in between.
        write(database, () => {
          const rows = page.all(...of(type), after, chunk)
          if (rows.length > 0)
            take(
              rows.map((row) => ({
                index: index++,
                record: {
                  key: keyOf(type, String(row.external_id)),
                  type,
                  external_id: String(row.external_id),
                  operation: "delete",
                  ...(row.revision == null ? {} : { revision: Number(row.revision) }),
                },
              })),
            )
          after = Number(rows.at(-1)?.id ?? after)
          more = rows.length === chunk
        })
    }
    return held
  }
}
