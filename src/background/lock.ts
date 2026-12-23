import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { resolvePaths, writeSecurely } from "@wirecat/cli-base"
import { clearStaleLock } from "../files/stale-lock.js"
import type { AppIdentity } from "../ports/app.js"
import { alive, processIdentity } from "./processes.js"
import type { RelayAddress } from "./relay.js"

export interface Lock {
  pid: number
  startedAt: string
  /** `processIdentity` of the holder, written with the lock: after a crash or a reboot its PID is handed out again. */
  process?: string
  /** Set once the connection is open and updates arrive — before it, `serve` is still starting. */
  listeningAt?: string
  /** The CLI version this serve runs: after an update it goes on running the old code until restarted. */
  version?: string
  /** Set once serve runs commands for clients on its connection — a messenger with `connection: "exclusive"`. */
  relay?: RelayAddress
  /** Set while serve stays up but cannot connect because the keyring is locked; it looks again by itself. */
  waiting?: { reason: string; since: string }
}

export const lockPath = (app: AppIdentity, profile: string, env: NodeJS.ProcessEnv) =>
  join(resolvePaths({ appName: app.appName, prefix: app.envPrefix, env }).state, "serve", `${profile}.lock`)

export const readLock = (path: string): Lock | undefined => {
  try {
    return parseLock(readFileSync(path, "utf8"))
  } catch {
    return undefined
  }
}

const parseLock = (text: string): Lock | undefined => {
  try {
    const lock = JSON.parse(text) as Partial<Lock>
    return typeof lock.pid === "number" && typeof lock.startedAt === "string" ? (lock as Lock) : undefined
  } catch {
    return undefined
  }
}

/** False when the lock's PID now belongs to another process than the one that wrote it; true when nothing shows that. */
export const sameProcess = (lock: Lock): boolean => {
  if (lock.process === undefined) return true
  const now = processIdentity(lock.pid)
  return now === undefined || now === lock.process
}

/** Whether the process that wrote the lock still runs. Ask this, never `alive(lock.pid)`. */
export const holderRuns = (lock: Lock): boolean => alive(lock.pid) && sameProcess(lock)

const lockText = (lock: Lock): string => {
  const own = lock.pid === process.pid ? processIdentity(lock.pid) : undefined
  return `${JSON.stringify(own ? { ...lock, process: own } : lock)}\n`
}

export const holdLock = (path: string, lock: Lock) => writeSecurely(path, lockText(lock), 0o600)

const TAKE_TRIES = 1200
const RETRY_MS = 5
const pause = new Int32Array(new SharedArrayBuffer(4))

/**
 * Takes the lock unless a live process holds it, and then answers that holder. The lock appears by
 * `link`, which fails if the file exists, and appears already written: two serves started in the same
 * instant cannot both pass, and none reads a half-written lock as stale. While another process clears a dead
 * holder's lock this one waits, for at most about 6 s.
 */
export const takeLock = (path: string, lock: Lock): Lock | undefined => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const draft = `${path}.${lock.pid}.tmp`
  writeFileSync(draft, lockText(lock), { mode: 0o600 })
  const holderIn = (held: Lock | undefined) => (held && held.pid !== lock.pid && holderRuns(held) ? held : undefined)
  try {
    for (let attempt = 0; attempt < TAKE_TRIES; attempt++) {
      if (attempt > 1) Atomics.wait(pause, 0, 0, RETRY_MS)
      try {
        linkSync(draft, path)
        return undefined
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      }
      const held = holderIn(readLock(path))
      if (held) return held
      clearStaleLock(path, (text) => holderIn(parseLock(text)) === undefined)
    }
    throw new Error(`could not take the lock ${path}: it keeps changing`)
  } finally {
    rmSync(draft, { force: true })
  }
}

/** Only the process that holds the lock removes it: one refused as a second serve must not free it. */
export const releaseLock = (path: string, pid = process.pid) => {
  if (readLock(path)?.pid === pid) rmSync(path, { force: true })
}

/**
 * When serve last had the store current, beside the lock and kept after it stops: a messenger with no full sync (wa)
 * has no other time to show. Written on connect and every minute after, so a serve that was killed still leaves one.
 */
export const currentPath = (lock: string) => lock.replace(/\.lock$/, ".current")

export const markCurrent = (lock: string, at = new Date()) =>
  writeSecurely(currentPath(lock), `${JSON.stringify({ at: at.toISOString() })}\n`, 0o600)

export const readCurrent = (lock: string): string | undefined => {
  try {
    const { at } = JSON.parse(readFileSync(currentPath(lock), "utf8")) as { at?: unknown }
    return typeof at === "string" ? at : undefined
  } catch {
    return undefined
  }
}

/** The profiles a serve is running for now — what an update must restart for its new code to run. @experimental */
export const servingProfiles = (app: AppIdentity, env: NodeJS.ProcessEnv): string[] => {
  const dir = dirname(lockPath(app, "default", env))
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((name) => name.endsWith(".lock"))
    .map((name) => name.slice(0, -".lock".length))
    .filter((profile) => {
      const lock = readLock(lockPath(app, profile, env))
      return lock !== undefined && holderRuns(lock)
    })
}
