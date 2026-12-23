import { CliError } from "@wirecat/cli-base"
import type { EnvelopeSource } from "../../domain/records.js"
import type { StoreContext } from "./open.js"
import type { RunItem } from "./record-run.js"
import { read, write } from "./transaction.js"

/**
 * A run that read some parts of the source whole: a LinkedIn archive's files, or a snapshot's domains. Each record
 * keeps the parts that listed it (`RunItem.units`); one whose every part was read whole, and none of them lists it
 * anymore, is deleted as a sent `delete` is. A part the run did not read deletes nothing.
 */
export interface CompleteRun {
  /** The parts this run read whole. A part cut short must not be here: what it no longer lists would go. */
  units: readonly string[]
  /** Parts read with rows the caller could not read. A lost row is no deletion, so each is held unless `allowDeletions` covers it. */
  unread?: readonly string[]
  /** When the caller began to read the source, in ms: a record another import wrote since then stays. */
  since: number
  /** How many records a held part may still drop: the caller's `sync --allow-deletions <count>`. */
  allowDeletions?: number
}

/** What a complete run did with one part it read. */
export interface SweptUnit {
  unit: string
  /** Live records this part had listed before the run. */
  stored: number
  /** Records this run listed from it. */
  listed: number
  /** Stored records it no longer lists, also those another part still lists. */
  unlisted: number
  /** Of those, the ones no part lists anymore, deleted. */
  deleted: number
  /** Why it dropped nothing, and what lets it through. */
  held?: string
}

export interface Sweep {
  /** Records deleted because no part lists them anymore; they are in the receipt's `deleted` too. */
  deleted: number
  units: SweptUnit[]
}

/** A part that would lose more than this share of its records is held: a part that failed lists few. */
const MOST_UNLISTED = 0.5
/** Below this many stored records a part may lose any share of them, but never all to an empty list. */
const GUARDED_FROM = 10

const checked = (name: string, value: number) => {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new CliError("validation_error", `complete.${name} takes a whole number, 0 or more`)
  return value
}

const unitsOf = (raw: unknown): string[] => (raw == null ? [] : (JSON.parse(String(raw)) as string[]))

/**
 * Counts each part's stored records before the run writes, so that what the run itself creates or brings back does
 * not count as stored and cannot hide a full replacement from the guard.
 */
export const recordSweepOver = ({ database }: StoreContext, source: EnvelopeSource, complete: CompleteRun) => {
  const since = checked("since", complete.since)
  const allowed = checked("allowDeletions", complete.allowDeletions ?? 0)
  const unread = new Set(complete.unread ?? [])
  const seen = [...new Set([...complete.units, ...unread])]
  if (!seen.every((unit) => typeof unit === "string" && unit !== ""))
    throw new CliError("validation_error", "complete.units takes the names of the parts read, none empty")
  const account =
    "FROM records r JOIN accounts a ON a.id = r.account_id WHERE a.provider = ? AND a.external_id = ? " +
    "AND r.deleted_at IS NULL AND r.units IS NOT NULL"
  const ofAccount = [source.provider, source.account] as const
  const tally = (query: string, ...params: (string | number)[]) =>
    new Map(
      database
        .prepare(query)
        .all(...params)
        .map((row) => [String(row.unit), Number(row.n)] as const),
    )
  const perUnit = `SELECT j.value AS unit, count(*) AS n ${account.replace("WHERE", ", json_each(r.units) j WHERE")}`
  const stored = read(database, () => tally(`${perUnit} GROUP BY j.value`, ...ofAccount))

  /**
   * `table` names the run's TEMP table of the records it took, `refused` the identities (`type\u0001external_id`) it
   * refused before writing them, and `take` writes one chunk of items.
   */
  return (
    table: string,
    {
      refused,
      chunk,
      from,
      take,
    }: { refused: Set<string>; chunk: number; from: number; take: (items: RunItem[]) => void },
  ): Sweep => {
    const listed = tally(
      `SELECT k.value AS unit, count(*) AS n FROM temp.${table} run, json_each(run.units) k ` +
        "WHERE run.record_id IS NOT NULL GROUP BY k.value",
    )
    const inRun = database.prepare(`SELECT record_id, units FROM temp.${table} WHERE identity = ?`)
    /** The parts that list the record now, or undefined for a record the sweep must leave as it is. */
    const listingOf = (row: Record<string, unknown>): string[] | undefined => {
      const identity = `${String(row.type)}\u0001${String(row.external_id)}`
      if (refused.has(identity)) return undefined
      const taken = inRun.get(identity)
      // Refused when written, or listed by a caller that named no part: nothing says a part dropped it.
      if (taken) return taken.record_id == null || taken.units == null ? undefined : unitsOf(taken.units)
      // Written by another import since the source was read: newer than the list.
      return Number(row.updated_at) < since ? [] : undefined
    }
    const page = database.prepare(
      `SELECT r.id, r.type, r.external_id, r.revision, r.units, r.updated_at ${account} AND r.id > ? ORDER BY r.id LIMIT ?`,
    )
    const pages = (each: (rows: Record<string, unknown>[]) => void) => {
      for (let after = 0, more = true; more; ) {
        const rows = page.all(...ofAccount, after, chunk)
        each(rows)
        after = Number(rows.at(-1)?.id ?? after)
        more = rows.length === chunk
      }
    }

    const unlisted = new Map<string, number>()
    const seenSet = new Set(seen)
    read(database, () =>
      pages((rows) => {
        for (const row of rows) {
          const by = listingOf(row)
          if (by === undefined) continue
          for (const unit of unitsOf(row.units))
            if (seenSet.has(unit) && !by.includes(unit)) unlisted.set(unit, (unlisted.get(unit) ?? 0) + 1)
        }
      }),
    )
    const heldBy = (unit: string, gone: number, count: number, before: number): string | undefined => {
      if (gone <= allowed) return undefined
      const through = `Check the source, then run sync --allow-deletions ${gone} to let them through`
      if (unread.has(unit))
        return `${unit} has rows that could not be read, so the ${gone} stored records it no longer lists stay. ${through}`
      if (count > 0 && (before < GUARDED_FROM || gone <= before * MOST_UNLISTED)) return undefined
      return `${unit} listed ${count} records and no longer lists ${gone} of the ${before} stored, so they stay. ${through}`
    }
    const units = seen.map((unit): SweptUnit => {
      const gone = unlisted.get(unit) ?? 0
      const count = listed.get(unit) ?? 0
      const before = stored.get(unit) ?? 0
      const held = gone === 0 ? undefined : heldBy(unit, gone, count, before)
      return { unit, stored: before, listed: count, unlisted: gone, deleted: 0, ...(held ? { held } : {}) }
    })
    const active = new Set(units.filter(({ held }) => held === undefined).map(({ unit }) => unit))
    const report = new Map(units.map((one) => [one.unit, one]))

    const keyTaken = database.prepare(`SELECT 1 FROM temp.${table} WHERE key = ?`)
    const keyOf = (type: string, externalId: string) => {
      let key = `unlisted:${type}:${externalId}`
      while (keyTaken.get(key)) key = `unlisted:${key}`
      return key
    }
    const keep = database.prepare("UPDATE records SET units = ? WHERE id = ?")
    const isDeleted = database.prepare("SELECT 1 FROM records WHERE id = ? AND deleted_at IS NOT NULL")
    let deleted = 0
    let index = from
    if (active.size > 0)
      // Each page read and written in one transaction, so that no other process's write comes in between.
      pages((rows) =>
        write(database, () => {
          const gone: { id: number; had: string[]; item: RunItem }[] = []
          for (const row of rows) {
            const by = listingOf(row)
            if (by === undefined) continue
            const had = unitsOf(row.units)
            const left = had.filter((unit) => !active.has(unit) || by.includes(unit))
            if (left.length === had.length) continue
            if (left.length > 0 || by.length > 0) {
              keep.run(JSON.stringify(left), Number(row.id))
              continue
            }
            const type = String(row.type)
            const externalId = String(row.external_id)
            const item: RunItem = {
              index: index++,
              record: {
                key: keyOf(type, externalId),
                type,
                external_id: externalId,
                operation: "delete",
                ...(row.revision == null ? {} : { revision: Number(row.revision) }),
              },
            }
            gone.push({ id: Number(row.id), had, item })
          }
          if (gone.length > 0) take(gone.map(({ item }) => item))
          for (const { id, had } of gone) {
            if (!isDeleted.get(id)) continue
            keep.run("[]", id)
            deleted += 1
            for (const unit of had) (report.get(unit) as SweptUnit).deleted += 1
          }
        }),
      )
    return { deleted, units }
  }
}
