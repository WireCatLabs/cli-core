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
  /** Parts read with rows the caller could not read: each is reported and held, since a lost row is no deletion. */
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

  /** `table` names the run's TEMP table of listed records; `take` writes one chunk of items. */
  return (
    table: string,
    {
      refused,
      chunk,
      from,
      take,
    }: { refused: Set<string>; chunk: number; from: number; take: (items: RunItem[]) => void },
  ): Sweep => {
    const listedBy = `(SELECT run.units FROM temp.${table} run WHERE run.record_id = r.id)`
    const listed = tally(
      `SELECT k.value AS unit, count(*) AS n FROM temp.${table} run, json_each(run.units) k ` +
        "WHERE run.record_id IS NOT NULL GROUP BY k.value",
    )
    // A record no longer listed and written by another import since the source was read is newer than the list.
    const unlisted = tally(
      `${perUnit} AND NOT EXISTS (SELECT 1 FROM json_each(coalesce(${listedBy}, '[]')) k WHERE k.value = j.value) ` +
        `AND (${listedBy} IS NOT NULL OR r.updated_at < ?) GROUP BY j.value`,
      ...ofAccount,
      since,
    )
    const heldBy = (unit: string, gone: number, count: number, before: number): string | undefined => {
      const stay = `so the ${gone} stored records it no longer lists stay; none was marked deleted`
      if (unread.has(unit)) return `${unit} has rows that could not be read, ${stay}`
      if (refused.has(unit)) return `a record from ${unit} was refused, ${stay}`
      const many = count === 0 || (before >= GUARDED_FROM && gone > before * MOST_UNLISTED)
      if (!many || gone <= allowed) return undefined
      return (
        `${unit} listed ${count} records, so ${gone} of the ${before} stored would be dropped; none was. Check the ` +
        `source, then run sync --allow-deletions ${gone} to let them through`
      )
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

    const taken = database.prepare(`SELECT 1 FROM temp.${table} WHERE key = ?`)
    const keyOf = (type: string, externalId: string) => {
      let key = `unlisted:${type}:${externalId}`
      while (taken.get(key)) key = `unlisted:${key}`
      return key
    }
    const page = database.prepare(
      `SELECT r.id, r.type, r.external_id, r.revision, r.units, r.updated_at, ${listedBy} AS listed ${account} ` +
        "AND r.id > ? ORDER BY r.id LIMIT ?",
    )
    const keep = database.prepare("UPDATE records SET units = ? WHERE id = ?")
    let deleted = 0
    let index = from
    if (active.size > 0)
      for (let after = 0, more = true; more; )
        // Read and written in one transaction, so that no other process's write comes in between.
        write(database, () => {
          const rows = page.all(...ofAccount, after, chunk)
          const gone: RunItem[] = []
          for (const row of rows) {
            const had = unitsOf(row.units)
            const by = row.listed == null ? undefined : unitsOf(row.listed)
            if (by === undefined && Number(row.updated_at) >= since) continue
            const left = had.filter((unit) => !active.has(unit) || by?.includes(unit))
            if (left.length === had.length) continue
            keep.run(JSON.stringify(left), Number(row.id))
            if (left.length > 0 || by !== undefined) continue
            for (const unit of had) (report.get(unit) as SweptUnit).deleted += 1
            deleted += 1
            const type = String(row.type)
            gone.push({
              index: index++,
              record: {
                key: keyOf(type, String(row.external_id)),
                type,
                external_id: String(row.external_id),
                operation: "delete",
                ...(row.revision == null ? {} : { revision: Number(row.revision) }),
              },
            })
          }
          if (gone.length > 0) take(gone)
          after = Number(rows.at(-1)?.id ?? after)
          more = rows.length === chunk
        })
    return { deleted, units }
  }
}
