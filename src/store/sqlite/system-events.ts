import { CliError } from "@wirecat/cli-base"
import type { ListResult } from "@wirecat/cli-base/standards"
import {
  allowedData,
  SYSTEM_EVENT_LEVELS,
  type SystemEventCategory,
  type SystemEventLevel,
  systemEventType,
} from "../../system-events/types.js"
import type { CacheDatabase, SqlValue } from "../driver.js"
import { openCache } from "../open.js"
import type { AccountKey } from "../types.js"
import type { StoreContext } from "./open.js"
import { read, writeBatch } from "./transaction.js"
import { forgetJournal } from "./vector-journal.js"

const DAY = 86_400_000
export const FLOOD_ROWS = 1_000
export const STORE_ID_SETTING = "events_store_id"
const FLOOR_SETTING = "events_floor"

/** The owner's retention (2026-12-03): by level, `audit` as long as an error; past the cap the oldest `info` goes first. */
export const EVENT_RETENTION = {
  infoMs: 14 * DAY,
  noticeMs: 30 * DAY,
  errorMs: 90 * DAY,
  maxRows: 50_000,
}

/** @experimental */
export interface SystemEventInput {
  type: string
  /** The CLI that writes it: `tg`, `wcat`. */
  tool: string
  profile?: string | null
  /** Recorded when the store holds the account; an event never adds one. */
  account?: AccountKey | number | null
  /** A ref, such as `schedule:morning`; an account's events default to `account:<id>`. */
  subject?: string | null
  run?: string | null
  data?: Record<string, unknown>
}

/** @experimental */
export interface SystemEvent {
  seq: number
  type: string
  category: SystemEventCategory
  level: SystemEventLevel
  tool: string
  profile: string | null
  accountId: number | null
  subject: string | null
  run: string | null
  data: Record<string, string | number>
  count: number
  at: string
  lastAt: string
}

/** @experimental */
export interface SystemEventFilter {
  /** Events after this `seq`, oldest first; left out, the newest `limit` of them. */
  since?: number
  /** Exact types, or `sync.*` for every type of an area; any of them. */
  types?: string[]
  categories?: SystemEventCategory[]
  levels?: SystemEventLevel[]
  tools?: string[]
  profile?: string
  limit?: number
  /**
   * Reads what is kept after `since` even when some events after it were pruned, instead of refusing: pruning takes
   * `info` first, so `error` rows below the floor can still be there. `watch` says it was truncated and goes on.
   */
  allowTruncated?: boolean
}

/** @experimental */
export interface SystemEventsPosition {
  /** Changes when the file is replaced by `store reset` or `store restore`. */
  store: string
  /** The newest `seq`; 0 when none was ever written. */
  head: number
  /** No event at or below this `seq` is still kept for certain: a cursor below it may have missed some. */
  floor: number
}

/** @experimental */
export interface SystemEventsStore {
  /** Refuses a type the registry does not list; drops `data` keys it does not allow. */
  emit(input: SystemEventInput): Promise<{ seq: number; collapsed: boolean }>
  /** Refuses a `since` below the floor (`system-events.truncated`), with `since`, `floor` and `head`. */
  list(filter?: SystemEventFilter): Promise<SystemEventsPosition & ListResult<SystemEvent>>
  position(): Promise<SystemEventsPosition>
  /** SQLite's `data_version`: moves when another connection commits, so a watcher polls it before reading. */
  dataVersion(): Promise<number>
}

const accountIdOf = (database: CacheDatabase, account: SystemEventInput["account"]): number | null => {
  if (account === undefined || account === null) return null
  if (typeof account === "number") return account
  const row = database
    .prepare("SELECT id FROM accounts WHERE provider = ? AND external_id = ?")
    .get(account.provider, String(account.account))
  return row ? Number(row.id) : null
}

const settingOf = (database: CacheDatabase, key: string): string | undefined => {
  const row = database.prepare("SELECT value FROM store_settings WHERE key = ?").get(key)
  return row ? String(row.value) : undefined
}

const setSetting = (database: CacheDatabase, key: string, value: string, now: number) =>
  database.prepare("INSERT OR REPLACE INTO store_settings (key, value, at) VALUES (?, ?, ?)").run(key, value, now)

/**
 * The write itself, for a caller already inside a transaction: the migration runner records `store.migrated` in the
 * transaction that migrated. The collapse and the flood check read and write in that one transaction, so two
 * processes never both add a row.
 */
export const insertSystemEvent = (
  database: CacheDatabase,
  input: SystemEventInput,
  now: number,
): { seq: number; collapsed: boolean } => {
  const entry = systemEventType(input.type)
  if (!entry)
    throw new CliError("validation_error", `"${input.type}" is not a system event type`, {
      reason: "system-events.unknown-type",
    })
  const accountId = accountIdOf(database, input.account)
  const subject = input.subject ?? (accountId === null ? null : `account:${accountId}`)
  const profile = input.profile ?? null
  const data = JSON.stringify(allowedData(entry, input.data))
  const run = input.run ?? null
  const insert = (count: number, at: number) =>
    Number(
      database
        .prepare(
          "INSERT INTO system_events " +
            "(type, category, level, tool, profile, account_id, subject, run, data, count, at, last_at) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
        )
        .get(
          entry.type,
          entry.category,
          entry.level,
          input.tool,
          profile,
          accountId,
          subject,
          run,
          data,
          count,
          at,
          now,
        )?.id,
    )
  if (entry.collapse > 0) {
    const last = database
      .prepare(
        "SELECT id, count, at FROM system_events WHERE type = ? AND tool = ? AND profile IS ? AND subject IS ? " +
          "ORDER BY id DESC LIMIT 1",
      )
      .get(entry.type, input.tool, profile, subject)
    // The repeat takes a new seq, so the newest row is still the newest state and a reader after the old one sees it.
    if (last && now - Number(last.at) <= entry.collapse * 1000) {
      database.prepare("DELETE FROM system_events WHERE id = ?").run(Number(last.id))
      return { seq: insert(Number(last.count) + 1, Number(last.at)), collapsed: true }
    }
  }
  const today = Number(
    database.prepare("SELECT count(*) AS n FROM system_events WHERE type = ? AND at >= ?").get(entry.type, now - DAY)
      ?.n,
  )
  if (today >= FLOOD_ROWS && entry.type !== "events.flooded") {
    const flooded = database
      .prepare(
        "SELECT id FROM system_events WHERE type = 'events.flooded' AND subject = ? AND at >= ? ORDER BY id DESC",
      )
      .get(`type:${entry.type}`, now - DAY)
    // One row a day that only counts, so a flood does not wake every reader once a row.
    if (flooded)
      database
        .prepare("UPDATE system_events SET count = count + 1, last_at = ? WHERE id = ?")
        .run(now, Number(flooded.id))
    else
      insertSystemEvent(
        database,
        {
          type: "events.flooded",
          tool: input.tool,
          subject: `type:${entry.type}`,
          data: { type: entry.type, rows: today },
        },
        now,
      )
    // Past the flood only the count goes on; the row keeps its own data, which may be another subject's.
    const last = database
      .prepare("SELECT id FROM system_events WHERE type = ? ORDER BY id DESC LIMIT 1")
      .get(entry.type)
    if (last) {
      database.prepare("UPDATE system_events SET count = count + 1, last_at = ? WHERE id = ?").run(now, Number(last.id))
      return { seq: Number(last.id), collapsed: true }
    }
  }
  return { seq: insert(1, now), collapsed: false }
}

const eventOf = (row: Record<string, unknown>): SystemEvent => ({
  seq: Number(row.id),
  type: String(row.type),
  category: row.category as SystemEventCategory,
  level: row.level as SystemEventLevel,
  tool: String(row.tool),
  profile: row.profile == null ? null : String(row.profile),
  accountId: row.account_id == null ? null : Number(row.account_id),
  subject: row.subject == null ? null : String(row.subject),
  run: row.run == null ? null : String(row.run),
  data: row.data == null ? {} : JSON.parse(String(row.data)),
  count: Number(row.count),
  at: new Date(Number(row.at)).toISOString(),
  lastAt: new Date(Number(row.last_at)).toISOString(),
})

const positionOf = (database: CacheDatabase): SystemEventsPosition => ({
  store: settingOf(database, STORE_ID_SETTING) ?? "",
  head: Number(
    database.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'system_events'").get()?.seq ??
      database.prepare("SELECT coalesce(max(id), 0) AS seq FROM system_events").get()?.seq ??
      0,
  ),
  floor: Number(settingOf(database, FLOOR_SETTING) ?? 0),
})

const TYPE_PATTERN = /^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)*(\.\*)?$/

const typeClause = (types: string[]): { sql: string; values: SqlValue[] } => {
  for (const type of types)
    if (!TYPE_PATTERN.test(type))
      throw new CliError("validation_error", `"${type}" is not a type or a pattern such as sync.*`, {
        param: "type",
      })
  const parts = types.map((type) => (type.endsWith(".*") ? "type LIKE ? ESCAPE '\\'" : "type = ?"))
  const values = types.map((type) =>
    type.endsWith(".*") ? `${type.slice(0, -1).replace(/[\\%_]/g, (char) => `\\${char}`)}%` : type,
  )
  return { sql: `(${parts.join(" OR ")})`, values }
}

export const systemEventsStoreOver = (context: StoreContext, afterEmit: () => void = () => {}): SystemEventsStore => {
  const { database, now } = context
  return {
    emit: async (input) => {
      const written = writeBatch(database, () => insertSystemEvent(database, input, now()))
      afterEmit()
      return written
    },
    position: async () => positionOf(database),
    dataVersion: async () => Number(database.prepare("PRAGMA data_version").get()?.data_version),
    list: async (filter = {}) => read(database, () => listIn(database, filter)),
  }
}

/** In one read, so a prune by another process cannot fall between the floor check and the rows. */
const listIn = (database: CacheDatabase, filter: SystemEventFilter): SystemEventsPosition & ListResult<SystemEvent> => {
  const limit = Math.min(Math.max(filter.limit ?? 100, 1), 1000)
  const position = positionOf(database)
  if (filter.since !== undefined && filter.since < position.floor && !filter.allowTruncated)
    throw new CliError(
      "validation_error",
      `events after ${filter.since} were pruned up to ${position.floor}; start again from the head, ${position.head}`,
      { reason: "system-events.truncated", since: filter.since, floor: position.floor, head: position.head },
    )
  // A seq is never handed out twice, so one past the head is another file's: a reset or a restore replaced this one.
  if (filter.since !== undefined && filter.since > position.head && !filter.allowTruncated)
    throw new CliError(
      "validation_error",
      `seq ${filter.since} is past the newest event, ${position.head}; the store was replaced since`,
      { reason: "system-events.ahead", since: filter.since, floor: position.floor, head: position.head },
    )
  const where: string[] = []
  const values: SqlValue[] = []
  if (filter.since !== undefined) {
    where.push("id > ?")
    values.push(filter.since)
  }
  if (filter.types && filter.types.length > 0) {
    const clause = typeClause(filter.types)
    where.push(clause.sql)
    for (const value of clause.values) values.push(value)
  }
  for (const level of filter.levels ?? [])
    if (!SYSTEM_EVENT_LEVELS.includes(level))
      throw new CliError(
        "validation_error",
        `"${level}" is not an event level; a level is one of ${SYSTEM_EVENT_LEVELS.join(", ")}`,
        { param: "level" },
      )
  for (const [column, allowed] of [
    ["category", filter.categories],
    ["level", filter.levels],
    ["tool", filter.tools],
    ["profile", filter.profile === undefined ? undefined : [filter.profile]],
  ] as const)
    if (allowed !== undefined && allowed.length > 0) {
      where.push(`${column} IN (${allowed.map(() => "?").join(", ")})`)
      for (const value of allowed) values.push(value)
    }
  const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""
  const order = filter.since === undefined ? "DESC" : "ASC"
  const rows = database
    .prepare(`SELECT * FROM system_events ${clause} ORDER BY id ${order} LIMIT ?`)
    .all(...values, limit + 1)
  const hasMore = rows.length > limit
  const items = rows.slice(0, limit).map(eventOf)
  if (order === "DESC") items.reverse()
  return { ...position, items, hasMore }
}

const PRUNED_BY_AGE = (now: number): { where: string; values: SqlValue[] } => ({
  where:
    "(level = 'info' AND category <> 'audit' AND last_at < ?) OR " +
    "(level IN ('notice', 'warning') AND category <> 'audit' AND last_at < ?) OR " +
    "((level = 'error' OR category = 'audit') AND last_at < ?)",
  values: [now - EVENT_RETENTION.infoMs, now - EVENT_RETENTION.noticeMs, now - EVENT_RETENTION.errorMs],
})

/** Inside the daily log pruning. Moves the floor to the newest `seq` it dropped, so a cursor below it is told. */
export const pruneSystemEvents = (database: CacheDatabase, now: number): number => {
  if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'system_events'").get()) return 0
  const aged = PRUNED_BY_AGE(now)
  let floor = Number(
    database.prepare(`SELECT coalesce(max(id), 0) AS id FROM system_events WHERE ${aged.where}`).get(...aged.values)
      ?.id,
  )
  let pruned = database.prepare(`DELETE FROM system_events WHERE ${aged.where}`).run(...aged.values).changes
  const over = Number(database.prepare("SELECT count(*) AS n FROM system_events").get()?.n) - EVENT_RETENTION.maxRows
  if (over > 0) {
    const cut = "SELECT id FROM system_events ORDER BY level <> 'info', id LIMIT ?"
    floor = Math.max(floor, Number(database.prepare(`SELECT coalesce(max(id), 0) AS id FROM (${cut})`).get(over)?.id))
    pruned += database.prepare(`DELETE FROM system_events WHERE id IN (${cut})`).run(over).changes
  }
  if (floor > Number(settingOf(database, FLOOR_SETTING) ?? 0)) setSetting(database, FLOOR_SETTING, String(floor), now)
  return pruned
}

/** On every writable open: a store without an id gets one, so each file has its own from its first open on. */
export const ensureStoreId = (database: CacheDatabase, now: number): void => {
  if (settingOf(database, STORE_ID_SETTING) !== undefined) return
  database
    .prepare("INSERT OR IGNORE INTO store_settings (key, value, at) VALUES (?, ?, ?)")
    .run(STORE_ID_SETTING, crypto.randomUUID().replaceAll("-", ""), now)
}

/** `store restore` gives the file a new id, so a reader of the store it replaced starts again, even from a backup of it. */
export const renewStoreId = (database: CacheDatabase, now: number): void => {
  setSetting(database, STORE_ID_SETTING, crypto.randomUUID().replaceAll("-", ""), now)
}

/**
 * One event written straight into the file at `path`, without opening the store as a command does: no migration, no
 * fill and no pruning runs for it, so an event costs one short write. A file without the table, an older build's,
 * gets none; the open that migrates it records `store.migrated` instead.
 */
export const emitToFile = async (
  path: string,
  input: SystemEventInput,
  before: (database: CacheDatabase, now: number) => void = () => {},
): Promise<{ seq: number; collapsed: boolean } | undefined> => {
  const database = await openCache(path)
  try {
    if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'system_events'").get())
      return undefined
    const now = Date.now()
    return writeBatch(database, () => {
      before(database, now)
      return insertSystemEvent(database, input, now)
    })
  } finally {
    database.close()
  }
}

/**
 * After `store reset` or `store restore` put another file in place: its `store.reset` or `store.restored` event, and
 * for a restore a new store id and vector journal, so what follows the store it replaced starts again too. The command is done
 * whatever this says.
 */
export const noteStoreReplaced = async (
  path: string,
  { type, tool, schema }: { type: "store.reset" | "store.restored"; tool: string; schema: number },
): Promise<void> => {
  try {
    await emitToFile(path, { type, tool, data: { schema } }, (database, now) => {
      if (type === "store.restored") {
        renewStoreId(database, now)
        forgetJournal(database)
      }
      // A watcher of the replaced file goes on from the floor: this event, and nothing the backup held before it.
      setSetting(database, FLOOR_SETTING, String(positionOf(database).head), now)
    })
  } catch {}
}
