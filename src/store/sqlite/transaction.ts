import { AsyncLocalStorage } from "node:async_hooks"
import { CliError } from "@wirecat/cli-base"
import { sqliteCode } from "../../errors/failures.js"
import type { Stemmer, Stemmers } from "../../search/stem.js"
import type { CacheDatabase, CacheStatement } from "../driver.js"
import { checkJournal } from "../journal.js"
import { committedWrites, droppedWrites } from "../write-events.js"
import { drainInvolvementQueue } from "./involvement-queue.js"
import { drainMentions } from "./mention-drain.js"
import { drainStems, stemmerCache } from "./stems.js"

type Connection = {
  depth: number
  reading: boolean
  stemmerFor: (stemmers: Stemmers) => Stemmer
  /** When this connection last released the write lock, for `WIRECAT_LOCK_SLOW_MS`. */
  released?: number
  /** Whether this SQLite answers `wal_checkpoint(NOOP)`, read once. */
  countsWal?: boolean
}

type Drained = { stems: number; mentions: number; involvements: number }

/** One outermost write's times, kept only while `WIRECAT_LOCK_SLOW_MS` is set. */
type Hold = {
  threshold: number
  asked: number
  /** When it got the lock; the parts of the write follow from here. */
  began: number
  /** The end of the last part timed; at the end, when it let the lock go. */
  at: number
  /** Since this connection last released the lock: a loop that leaves no gap starves another process. */
  gap: number | undefined
  phases: Record<string, number>
  /** The automatic checkpoint, run after the lock is released. */
  checkpoint?: number
  drained?: Drained
  stack: string | undefined
}

const holdOf = (connection: Connection, stack: string | undefined): Hold | undefined => {
  const threshold = Number(process.env.WIRECAT_LOCK_SLOW_MS)
  if (!process.env.WIRECAT_LOCK_SLOW_MS || !Number.isFinite(threshold)) return undefined
  const now = performance.now()
  const gap = connection.released === undefined ? undefined : now - connection.released
  return { threshold, asked: now, began: now, at: now, gap, phases: {}, stack }
}

const lap = (hold: Hold | undefined, phase: string): void => {
  if (!hold) return
  const now = performance.now()
  hold.phases[phase] = now - hold.at
  hold.at = now
}

/** Frames a slow write names: its caller and the few above it, so a wrapper such as a store method's still leads to the command. */
const CALLER_FRAMES = 4

/**
 * The stack below `write` or `writeBatch`, cut by function reference rather than by file or name: a bundle puts
 * every module in one `index-*.js` and may rename `write` to `write2`, and then a filter by either printed
 * `reportHold` itself.
 */
const stackBelow = (entry: (...args: never[]) => unknown): string | undefined => {
  if (!process.env.WIRECAT_LOCK_SLOW_MS && watchers.size === 0) return undefined
  const target: { stack?: string } = {}
  Error.captureStackTrace(target, entry)
  return target.stack
}

export const callerOf = (stack: string | undefined): string => {
  const frames = (stack ?? "")
    .split("\n")
    .slice(1)
    .map((line) => line.trim().replace(/^at /, ""))
    .filter((line) => line && !line.includes("node:internal"))
    .slice(0, CALLER_FRAMES)
  return frames.length ? frames.join(" < ") : "unknown"
}

/**
 * With `WIRECAT_LOCK_SLOW_MS` set, every write that held the lock, or waited for it, that long prints to stderr how
 * long, in which part, who called it and what it drained, and a write that gave up waiting for the lock says so.
 * Another process waits at most `busy_timeout` (5 s) for the lock, so one long hold, or a loop that leaves no gap after its last commit, fails
 * that process with "database is locked". A diagnostic never fails the write it reports.
 */
const reportHold = (hold: Hold | undefined, outcome: "commit" | "rollback" | "busy"): void => {
  if (!hold) return
  try {
    const took = outcome === "busy" ? performance.now() - hold.asked : hold.at - hold.began
    // The wait counts too: a write that waited 3 s for another process and then held the lock for 10 ms names who
    // was kept waiting, which a hold alone does not.
    const checkpoint = hold.checkpoint ?? 0
    if (took < hold.threshold && hold.began - hold.asked < hold.threshold && checkpoint < hold.threshold) return
    const phases = Object.entries(hold.phases).map(([phase, ms]) => `${phase} ${ms.toFixed(0)} ms`)
    const { drained } = hold
    const parts =
      outcome === "busy"
        ? [`lock wait ${took.toFixed(0)} ms failed`]
        : [
            `lock ${took.toFixed(0)} ms ${outcome}`,
            ...(phases.length ? [phases.join(" ")] : []),
            ...(hold.checkpoint === undefined ? [] : [`checkpoint after the lock ${checkpoint.toFixed(0)} ms`]),
            `waited ${(hold.began - hold.asked).toFixed(0)} ms`,
            ...(hold.gap === undefined ? [] : [`${hold.gap.toFixed(1)} ms after the last commit`]),
            ...(drained
              ? [`drained stems ${drained.stems}, mentions ${drained.mentions}, involvements ${drained.involvements}`]
              : []),
          ]
    process.stderr.write(`${parts.join(", ")}: ${callerOf(hold.stack)}\n`)
  } catch {}
}

/** One committed outermost write: the rows it changed, triggers' rows included, and how long it held the lock. */
export type WriteSeen = { rows: number; heldMs: number; caller: string }

const watchers = new Set<(seen: WriteSeen) => void>()

/**
 * Calls `watcher` after each outermost write commits, until the returned function is called. A test over a large store
 * uses it to fail any write whose rows grow with the store: one such write held the lock 13 s on a 5.5 GB store.
 */
export const watchWrites = (watcher: (seen: WriteSeen) => void): (() => void) => {
  watchers.add(watcher)
  return () => void watchers.delete(watcher)
}

const totalChanges = (database: CacheDatabase): number =>
  Number(Object.values(database.prepare("SELECT total_changes()").get() ?? {})[0])

const rehearsal = new AsyncLocalStorage<CacheDatabase>()

const SQLITE_BUSY = 5
const pause = new Int32Array(new SharedArrayBuffer(4))

export const isBusy = (error: unknown): boolean => sqliteCode(error) === SQLITE_BUSY

/**
 * Takes the write lock, waiting as long as the connection's `busy_timeout`. SQLite's own wait sleeps 1 ms, then up to
 * 100 ms between tries, so a process that commits and begins again at once is never seen free and the waiter fails
 * with "database is locked" after the full timeout. Trying every millisecond sees a gap of a fraction of a
 * millisecond between two writes; a writer that leaves none still starves it, hence the pause after a write that
 * waited. Answers whether it had to wait.
 */
export const beginImmediate = (database: CacheDatabase): boolean => {
  const timeout = Number(database.prepare("PRAGMA busy_timeout").get()?.timeout ?? 0)
  const deadline = Date.now() + timeout
  database.exec("PRAGMA busy_timeout = 0")
  try {
    for (let waited = false; ; waited = true) {
      try {
        database.exec("BEGIN IMMEDIATE")
        return waited
      } catch (error) {
        if (!isBusy(error) || Date.now() >= deadline) throw error
        Atomics.wait(pause, 0, 0, 1)
      }
    }
  } finally {
    database.exec(`PRAGMA busy_timeout = ${timeout}`)
  }
}

/**
 * On some errors (a full disk, an I/O error) SQLite has already rolled the transaction back, and the ROLLBACK then
 * fails with "no transaction is active". That failure must not take the place of the error that ended it.
 */
export const rollBack = (database: CacheDatabase, sql = "ROLLBACK"): void => {
  try {
    database.exec(sql)
  } catch {}
}

const connections = new WeakMap<CacheDatabase, Connection>()

const connectionOf = (database: CacheDatabase): Connection => {
  let connection = connections.get(database)
  if (!connection) {
    connection = { depth: 0, reading: false, stemmerFor: stemmerCache() }
    connections.set(database, connection)
  }
  return connection
}

/**
 * One write transaction. The outermost takes the write lock at once (`BEGIN IMMEDIATE`): a deferred one that
 * reads first fails with SQLITE_BUSY when another process writes in between, and tg, max, memo and zm share
 * the file. A nested call is a savepoint. The outermost recomputes what the triggers queued (stems, mentions,
 * involvements) before it commits. `beforeCommit` runs after that, so a check there can still roll it back.
 */
export const write = <T>(
  database: CacheDatabase,
  body: () => T,
  { beforeCommit, rebuildable }: { beforeCommit?: () => void; rebuildable?: boolean } = {},
) => {
  const stack = stackBelow(write)
  const restore = rebuildable && connectionOf(database).depth === 0 ? syncOnlyAtCheckpoint(database) : undefined
  try {
    return transact(database, body, true, stack, beforeCommit)
  } finally {
    // A failed restore must not take the place of the error that ended the write.
    try {
      restore?.()
    } catch {}
  }
}

/**
 * For a `rebuildable` write, one whose rows the next run computes again (vectors, chunks): `synchronous = NORMAL` until
 * it commits. With the default FULL, `COMMIT` syncs the WAL to disk while it still holds the write lock; on a busy disk
 * that took up to 2.7 s, and another process waited 4.4 s for the lock (cli-testing performance/store/lock-hold/
 * commit-under-lock). With NORMAL the WAL is synced at the next checkpoint, which runs without the lock. A power loss
 * may then lose the last such writes, never the store's consistency. The next FULL commit syncs them with its own.
 */
const syncOnlyAtCheckpoint = (database: CacheDatabase): (() => void) | undefined => {
  const level = Number(Object.values(database.prepare("PRAGMA synchronous").get() ?? {})[0])
  if (!(level > 1)) return undefined
  database.exec("PRAGMA synchronous = NORMAL")
  return () => database.exec(`PRAGMA synchronous = ${level}`)
}

const pragmaValues = (database: CacheDatabase, sql: string): number[] =>
  Object.values(database.prepare(sql).get() ?? {}).map(Number)

/** SQLite 3.51.0 added `NOOP`; an older one takes an unknown mode for PASSIVE and would copy pages on every write. */
const NOOP_SINCE = [3, 51, 0]

const countsWal = (database: CacheDatabase, connection: Connection): boolean => {
  connection.countsWal ??= (() => {
    const version = String(Object.values(database.prepare("SELECT sqlite_version()").get() ?? {})[0]).split(".")
    for (const [at, least] of NOOP_SINCE.entries()) {
      const part = Number(version[at])
      if (part !== least) return part > least
    }
    return true
  })()
  return connection.countsWal
}

/**
 * SQLite runs its automatic checkpoint inside the `COMMIT` call but after it lets the write lock go
 * (https://www.sqlite.org/c3ref/wal_hook.html), so a timed write counted it as time under the lock, and a slow
 * checkpoint read as a hold that kept other processes waiting. A timed write holds it off over `COMMIT` and runs it
 * right after (`checkpointPast`): the same PASSIVE checkpoint at the same WAL size. Answers the size to put back, or
 * nothing when the automatic checkpoint is off or this SQLite cannot read the WAL's size without copying pages.
 */
const holdCheckpoint = (database: CacheDatabase, connection: Connection): number | undefined => {
  const every = pragmaValues(database, "PRAGMA wal_autocheckpoint")[0] ?? 0
  if (!(every > 0) || !countsWal(database, connection)) return undefined
  database.exec("PRAGMA wal_autocheckpoint = 0")
  return every
}

/** Answers whether it ran one. */
const checkpointPast = (database: CacheDatabase, every: number): boolean => {
  try {
    const [, frames = -1] = pragmaValues(database, "PRAGMA wal_checkpoint(NOOP)")
    if (frames < every) return false
    database.exec("PRAGMA wal_checkpoint(PASSIVE)")
    return true
  } catch {
    return false
  }
}

/**
 * A write to tables that queue no derived work, in a loop that budgets its lock time or reports what it did: a fill,
 * a backfill, a rebuild. It drains nothing, so it neither does nor hides another write's work; the queues wait for
 * the next `write`. The outermost pauses 2 ms after it commits: a loop that begins again at once leaves another
 * process's `write` a gap of microseconds, and it misses that gap until its 5 s wait runs out.
 */
export const writeBatch = <T>(database: CacheDatabase, body: () => T): T =>
  transact(database, body, false, stackBelow(writeBatch))

const BATCH_PAUSE_MS = 2

/**
 * A short pause between two writes of one loop: another process waiting for the lock tries every millisecond, and a
 * loop that begins again at once leaves it a gap of microseconds, so it waits out its 5 s however short each write is.
 */
export const letWaitersIn = (): void => void Atomics.wait(pause, 0, 0, BATCH_PAUSE_MS)

/**
 * Throws when a loop of short writes starts inside another write: its writes would become savepoints of that one, all
 * under one lock, and each pause between them would hold it too. A dry run holds the lock for its whole run anyway.
 */
export const assertOutsideWrite = (database: CacheDatabase): void => {
  const connection = connectionOf(database)
  // Inside a read, the first write of the loop refuses itself.
  if (connection.depth > 0 && !connection.reading && rehearsal.getStore() !== database)
    throw new Error("a write in batches cannot run inside another write")
}

/** Text one write of a backfill may cut into chunks: a page of 200 long rows held the lock for seconds. */
export const WRITE_TEXT_BYTES = 1024 * 1024

/**
 * The leading rows whose text fits `maxBytes`, and always the first, so a row longer than the budget still goes, alone.
 */
export const withinBytes = <T>(rows: readonly T[], bytesOf: (row: T) => number, maxBytes = WRITE_TEXT_BYTES): T[] => {
  let bytes = 0
  let taken = 0
  for (const row of rows) {
    bytes += bytesOf(row)
    if (taken > 0 && bytes > maxBytes) break
    taken += 1
  }
  return rows.slice(0, taken)
}

/**
 * A backfill paged by id. `ids` answers the `id` and `bytes` of up to `size` rows after a cursor, read outside the lock;
 * each write then reads, through `rows` (given a JSON list of ids), only the leading rows that fit `WRITE_TEXT_BYTES`,
 * so a page of long rows is never read or cut under the lock at once. `rows` repeats the page's conditions, so a row
 * changed in between is checked again under the lock. Answers whether `until` stopped it with rows left.
 */
export const backfillByBytes = (
  database: CacheDatabase,
  {
    ids,
    rows,
    size,
    until,
    after = 0,
  }: {
    ids: CacheStatement
    rows: CacheStatement
    size: number
    until: () => boolean
    after?: number
  },
  handle: (rows: Record<string, unknown>[], page: { more: boolean; lastId: number }) => void,
): boolean => {
  // A page is kept until used up: reading it again after each write measured up to `size` long texts each time.
  let found: Record<string, unknown>[] = []
  let full = false
  for (let cursor = after; ; ) {
    if (until()) return found.length > 0 || ids.all(cursor, 1).length > 0
    if (found.length === 0) {
      found = ids.all(cursor, size)
      full = found.length === size
    }
    const taken = withinBytes(found, ({ bytes }) => Number(bytes))
    const last = taken.at(-1)
    if (!last) return false
    found = found.slice(taken.length)
    const more = found.length > 0 || full
    const lastId = Number(last.id)
    write(database, () => handle(rows.all(JSON.stringify(taken.map(({ id }) => Number(id)))), { more, lastId }), {
      rebuildable: true,
    })
    if (!more) return false
    cursor = lastId
    letWaitersIn()
  }
}

const transact = <T>(
  database: CacheDatabase,
  body: () => T,
  drain: boolean,
  stack: string | undefined,
  beforeCommit?: () => void,
): T => {
  const connection = connectionOf(database)
  if (connection.reading) throw new Error("a store write cannot run inside a read")
  const outer = connection.depth === 0
  const name = `w${connection.depth + 1}`
  const hold = outer ? holdOf(connection, stack) : undefined
  let waited = false
  try {
    waited = outer && beginImmediate(database)
  } catch (error) {
    if (isBusy(error)) reportHold(hold, "busy")
    throw error
  }
  if (hold) hold.began = hold.at = performance.now()
  const watched = outer && watchers.size > 0 ? { rows: totalChanges(database), began: performance.now() } : undefined
  if (outer) droppedWrites(database)
  else database.exec(`SAVEPOINT ${name}`)
  connection.depth += 1
  try {
    const result = body()
    lap(hold, "body")
    if (outer && drain) {
      const drained = {
        stems: drainStems(database, connection.stemmerFor),
        mentions: drainMentions(database, Date.now()),
        involvements: drainInvolvementQueue(database),
      }
      if (hold) hold.drained = drained
      lap(hold, "drain")
    }
    beforeCommit?.()
    if (outer) checkJournal(database)
    lap(hold, "check")
    const checkpointAt = outer && (hold || watched) ? holdCheckpoint(database, connection) : undefined
    try {
      database.exec(outer ? "COMMIT" : `RELEASE ${name}`)
    } finally {
      if (checkpointAt) database.exec(`PRAGMA wal_autocheckpoint = ${checkpointAt}`)
    }
    lap(hold, "commit")
    if (outer) committedWrites(database)
    if (watched) {
      const seen = {
        rows: totalChanges(database) - watched.rows,
        heldMs: performance.now() - watched.began,
        caller: callerOf(stack),
      }
      for (const watcher of watchers) watcher(seen)
    }
    if (hold) connection.released = hold.at
    if (checkpointAt) {
      const began = performance.now()
      if (checkpointPast(database, checkpointAt) && hold) hold.checkpoint = performance.now() - began
    }
    reportHold(hold, "commit")
    // A write that had to wait has others waiting behind it, and its caller's next write would begin before they see
    // the lock free. Pausing only then costs an uncontended write nothing.
    if (outer && (waited || !drain)) letWaitersIn()
    return result
  } catch (error) {
    rollBack(database, outer ? "ROLLBACK" : `ROLLBACK TO ${name}; RELEASE ${name}`)
    if (outer) droppedWrites(database)
    if (hold) {
      hold.at = performance.now()
      connection.released = hold.at
    }
    reportHold(hold, "rollback")
    throw error
  } finally {
    connection.depth -= 1
  }
}

let rehearsals = 0

/** Whether a dry run holds a connection of this process now. */
export const rehearsing = (): boolean => rehearsals > 0

/** Calls `call` outside any dry run: a statement it runs is refused while one holds the connection. */
export const outsideRehearsal = <T>(call: () => T): T => rehearsal.exit(call)

type Methods = Record<string, unknown>

/**
 * Async work in one write transaction that is always rolled back: a dry run over a stream, whose later chunks must see
 * what earlier ones would write. Writes inside become savepoints. It holds the write lock for the whole run, and any
 * statement from outside its own async work meanwhile is refused (`store.dry-run`): on the `CacheDatabase` seam and on
 * the SQLite client under it, which Drizzle queries go through. Not a second connection: this process's other writers
 * would then wait on the lock with the event loop blocked, and the dry run could not go on meanwhile.
 */
export const rehearse = async <T>(
  { database, client }: { database: CacheDatabase; client?: unknown },
  body: () => Promise<T>,
): Promise<T> => {
  const connection = connectionOf(database)
  if (connection.depth > 0 || connection.reading) throw new Error("a rehearsal starts outside any transaction")
  // Anything else on the connection would land inside the dry run: its write rolled back with it, its read seeing
  // rows that never exist.
  const kept: [Methods, string, unknown, boolean][] = []
  const guard = (target: Methods, names: string[]) => {
    for (const name of names) {
      const call = target[name]
      if (typeof call !== "function") continue
      kept.push([target, name, call, Object.hasOwn(target, name)])
      target[name] = function (this: unknown, ...args: unknown[]) {
        if (rehearsal.getStore() !== database)
          throw new CliError("conflict", "a dry run of an import holds the store; try again once it ends", {
            reason: "store.dry-run",
          })
        return (call as (...args: unknown[]) => unknown).apply(this, args)
      }
    }
  }
  beginImmediate(database)
  connection.depth += 1
  guard(database as unknown as Methods, ["prepare", "exec"])
  if (client !== undefined && client !== null) guard(client as Methods, ["prepare", "exec", "query", "run"])
  rehearsals += 1
  try {
    return await rehearsal.run(database, body)
  } finally {
    rehearsals -= 1
    for (const [target, name, call, own] of kept.reverse())
      if (own) target[name] = call
      else delete target[name]
    connection.depth -= 1
    rollBack(database)
  }
}

/** Several queries that must see one state of the file. Never drains: that is the outer write's work, or nobody's. */
export const read = <T>(database: CacheDatabase, body: () => T): T => {
  const connection = connectionOf(database)
  const outer = connection.depth === 0
  const name = `r${connection.depth + 1}`
  database.exec(`SAVEPOINT ${name}`)
  connection.depth += 1
  if (outer) connection.reading = true
  try {
    const result = body()
    database.exec(`RELEASE ${name}`)
    return result
  } catch (error) {
    rollBack(database, `ROLLBACK TO ${name}; RELEASE ${name}`)
    throw error
  } finally {
    connection.depth -= 1
    if (outer) connection.reading = false
  }
}
