import { randomUUID } from "node:crypto"
import { closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs"
import { dirname } from "node:path"
import { CliError, realSleep, type SleepLike } from "@wirecat/cli-base"
import { clearStaleLock } from "../files/stale-lock.js"

const LOCK_WAIT_MS = 5_000
/** Longer than any holder takes; a lock this old was left by a process that died holding it. */
const LOCK_STALE_MS = 30_000
const RETRY_MS = 20
const pause = new Int32Array(new SharedArrayBuffer(4))

/**
 * Runs `body` with `<path>.lock` held, across processes. A lock file opened with `wx`, because `flock` is not
 * there on Windows. The wait blocks the thread: only for a caller that cannot be async (a consumer's own synchronous
 * `SendGuard.check`, the stable `RecipientList` methods), and for `recipients remove` and `clear`, which never connect
 * and so never run inside `serve`.
 */
export const withFileLock = <T>(path: string, what: string, body: () => T, waitMs = LOCK_WAIT_MS): T => {
  const lock = lockFor(path)
  const owner = randomUUID()
  const deadline = Date.now() + waitMs
  while (!taken(lock, owner)) {
    if (Date.now() >= deadline) throw lockTimeout(what, waitMs, lock)
    Atomics.wait(pause, 0, 0, RETRY_MS)
  }
  return holding(lock, owner, body)
}

/**
 * `withFileLock` that waits on timers, so the event loop keeps running while another process holds the lock: inside
 * `serve` a blocked thread would stall every relayed command and the messenger's keep-alives. The body still runs
 * synchronously, so nothing else interleaves while the lock is held.
 */
export const withFileLockAsync = async <T>(
  path: string,
  what: string,
  body: () => T,
  waitMs = LOCK_WAIT_MS,
  sleep: SleepLike = realSleep,
): Promise<T> => {
  const lock = lockFor(path)
  const owner = randomUUID()
  const deadline = Date.now() + waitMs
  while (!taken(lock, owner)) {
    if (Date.now() >= deadline) throw lockTimeout(what, waitMs, lock)
    await sleep(RETRY_MS)
  }
  return holding(lock, owner, body)
}

const lockFor = (path: string): string => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  return `${path}.lock`
}

const isStale = (writtenAt: number) => Date.now() - writtenAt > LOCK_STALE_MS

const taken = (lock: string, owner: string): boolean => {
  if (created(lock, owner)) return true
  if (!isStale(lockTime(lock))) return false
  clearStaleLock(lock, (_text, writtenAt) => isStale(writtenAt))
  return created(lock, owner)
}

const created = (lock: string, owner: string): boolean => {
  let file: number
  try {
    file = openSync(lock, "wx", 0o600)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    return false
  }
  try {
    writeSync(file, owner)
  } catch (error) {
    unlinkSync(lock)
    throw error
  } finally {
    closeSync(file)
  }
  return true
}

const holding = <T>(lock: string, owner: string, body: () => T): T => {
  try {
    return body()
  } finally {
    try {
      // One that took over 30 s may have lost the lock to another process, whose lock this must not free.
      if (readFileSync(lock, "utf8") === owner) unlinkSync(lock)
    } catch {}
  }
}

const lockTimeout = (what: string, waitMs: number, lock: string): CliError =>
  new CliError("timeout", `${what} stayed locked for ${waitMs / 1000}s (${lock})`)

const lockTime = (lock: string): number => {
  try {
    return statSync(lock).mtimeMs
  } catch {
    return Date.now()
  }
}
