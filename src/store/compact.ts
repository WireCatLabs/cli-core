import {
  existsSync,
  linkSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { dirname } from "node:path"
import { CliError } from "@wirecat/cli-base"
import type { CacheDatabase } from "./driver.js"
import { openCache, openFile } from "./open.js"
import { storeHolders } from "./recover.js"
import { readSharedSection, writeSharedSection } from "./shared-config.js"
import { openSqlite } from "./sqlite/open.js"

/** In the shared config beside `vector_backend`, so every CLI's `serve` and WireCat Desktop read the same choice. */
export const COMPACT_SETTING = "store_compact"
export const COMPACT_MODES = ["weekly", "off"] as const
export type CompactMode = (typeof COMPACT_MODES)[number]
export const DEFAULT_COMPACT_MODE: CompactMode = "weekly"

/** At or above this share of free pages a compact gives back enough disk to be worth its minutes. */
export const FREE_SHARE = 0.2
/**
 * SQLite adds every new page at the end of the file, for whichever table is writing, so the pages added since the
 * last compact are interleaved with each other's tables: their share estimates how much of the file is out of order
 * (a sync writes messages, chunks and vectors in turn). Reading it costs nothing, where measuring page order with
 * `dbstat` reads every page of a table — gigabytes on a large store.
 */
export const ADDED_SHARE = 0.25
/** A store never compacted has no baseline; below this size its page order costs a search little. */
export const FIRST_COMPACT_BYTES = 256 * 1024 * 1024
export const COMPACT_EVERY_MS = 7 * 24 * 60 * 60 * 1000
/** Local hours, from inclusive to exclusive: when nobody is likely to search and the machine is idle. */
export const COMPACT_HOURS = [2, 5] as const
/** The copy has to fit beside the store, plus room for the journal of the writes that follow it. */
const DISK_MARGIN = (expected: number) => Math.max(64 * 1024 * 1024, Math.ceil(expected * 0.1))

const STORE_PARTS = ["", "-wal", "-shm"]

export const keptPath = (store: string): string => `${store}.pre-compact`
export const copyPath = (store: string): string => `${store}.compacting`

const parseMode = (value: unknown, where: string, code: "configuration_error" | "validation_error"): CompactMode => {
  if (value === undefined || value === null) return DEFAULT_COMPACT_MODE
  if (typeof value === "string" && (COMPACT_MODES as readonly string[]).includes(value)) return value as CompactMode
  throw new CliError(code, `${COMPACT_SETTING}${where} must be one of ${COMPACT_MODES.join(", ")}`, {
    reason: "config.invalid",
    setting: COMPACT_SETTING,
  })
}

export const readCompactMode = (configFile: string): CompactMode =>
  parseMode(readSharedSection(configFile, COMPACT_SETTING), ` in ${configFile}`, "configuration_error")

export const writeCompactMode = (configFile: string, value: string | undefined): CompactMode => {
  const mode = parseMode(value, "", "validation_error")
  writeSharedSection(configFile, COMPACT_SETTING, value === undefined ? undefined : mode)
  return mode
}

/** Beside the store, as the other marks: the times and sizes of the newest compact, no content. */
export const compactMarkPath = (store: string): string => `${store}.compact.json`

export interface CompactMark {
  at: string
  tool: string
  bytes_before: number
  bytes_after: number
  /** The baseline the share of pages added since is measured against. */
  pages_after: number
  seconds: number
}

export const readCompactMark = (store: string): CompactMark | null => {
  try {
    const mark = JSON.parse(readFileSync(compactMarkPath(store), "utf8")) as CompactMark
    return typeof mark.at === "string" && Number.isFinite(mark.pages_after) ? mark : null
  } catch {
    return null
  }
}

const bytesOf = (path: string) => statSync(path, { throwIfNoEntry: false })?.size ?? 0

export interface CompactPlan {
  path: string
  /** The store file and its write-ahead log. */
  bytes: number
  pageSize: number
  pages: number
  freePages: number
  freePercent: number
  lastCompactAt: string | null
  /** Pages added since the last compact, as a share of the file: the page-order estimate; null when never compacted. */
  addedPercent: number | null
  expectedBytes: number
  neededDisk: number
  freeDisk: number
  enoughDisk: boolean
  worth: boolean
  why: string
}

const percent = (share: number) => Math.round(share * 1000) / 10

const freeBytesIn = (folder: string) => {
  const { bavail, bsize } = statfsSync(folder)
  return Number(bavail) * Number(bsize)
}

const partsBytes = (base: string) => STORE_PARTS.reduce((sum, suffix) => sum + bytesOf(`${base}${suffix}`), 0)

const leftoverBytes = (path: string) =>
  partsBytes(copyPath(path)) + (sameFile(keptPath(path), path) ? 0 : partsBytes(keptPath(path)))

/** Header reads only: answers in milliseconds on any size, and opens the file read-only. */
export const compactPlan = async (
  path: string,
  { diskFree = freeBytesIn }: { diskFree?: (folder: string) => number } = {},
): Promise<CompactPlan> => {
  const { database } = await openSqlite(path, { readOnly: true })
  let pageSize: number
  let pages: number
  let freePages: number
  try {
    const pragma = (name: string) => Number(database.prepare(`PRAGMA ${name}`).get()?.[name] ?? 0)
    pageSize = pragma("page_size")
    pages = pragma("page_count")
    freePages = pragma("freelist_count")
  } finally {
    database.close()
  }
  const mark = readCompactMark(path)
  const expectedBytes = (pages - freePages) * pageSize
  const neededDisk = expectedBytes + DISK_MARGIN(expectedBytes)
  // What a stopped run left beside the store is deleted before the copy, so its space counts as free.
  const freeDisk = diskFree(dirname(path)) + leftoverBytes(path)
  const freeShare = pages > 0 ? freePages / pages : 0
  const addedShare = mark && pages > 0 ? Math.max(0, pages - mark.pages_after) / pages : null
  const { worth, why } = worthOf({ freeShare, addedShare, bytes: pages * pageSize })
  return {
    path,
    bytes: bytesOf(path) + bytesOf(`${path}-wal`),
    pageSize,
    pages,
    freePages,
    freePercent: percent(freeShare),
    lastCompactAt: mark?.at ?? null,
    addedPercent: addedShare === null ? null : percent(addedShare),
    expectedBytes,
    neededDisk,
    freeDisk,
    enoughDisk: freeDisk >= neededDisk,
    worth,
    why,
  }
}

const worthOf = ({ freeShare, addedShare, bytes }: { freeShare: number; addedShare: number | null; bytes: number }) => {
  if (freeShare >= FREE_SHARE)
    return { worth: true, why: `${percent(freeShare)}% of the pages are free (${percent(FREE_SHARE)}% or more)` }
  if (addedShare === null)
    return bytes >= FIRST_COMPACT_BYTES
      ? { worth: true, why: "never compacted, and large enough for page order to slow a cold search" }
      : { worth: false, why: "never compacted, and too small for page order to matter" }
  if (addedShare >= ADDED_SHARE)
    return {
      worth: true,
      why: `${percent(addedShare)}% of the pages were added since the last compact (${percent(ADDED_SHARE)}% or more)`,
    }
  return {
    worth: false,
    why: `${percent(freeShare)}% free and ${percent(addedShare)}% added since the last compact, both under the threshold`,
  }
}

/**
 * Whether `serve`'s weekly check compacts now. Only in the night window, a week after the last compact, when the plan
 * says it is worth it and the copy fits; `why` is logged either way.
 */
export const compactDue = ({
  now,
  mode,
  plan,
}: {
  now: Date
  mode: CompactMode
  plan: Pick<CompactPlan, "lastCompactAt" | "worth" | "why" | "enoughDisk" | "neededDisk" | "freeDisk">
}): { due: boolean; why: string } => {
  if (mode === "off") return { due: false, why: `${COMPACT_SETTING} is off` }
  const hour = now.getHours()
  if (hour < COMPACT_HOURS[0] || hour >= COMPACT_HOURS[1])
    return { due: false, why: `outside ${COMPACT_HOURS[0]}:00–${COMPACT_HOURS[1]}:00 local time` }
  if (plan.lastCompactAt !== null && now.getTime() - Date.parse(plan.lastCompactAt) < COMPACT_EVERY_MS)
    return { due: false, why: `compacted less than a week ago, at ${plan.lastCompactAt}` }
  if (!plan.worth) return { due: false, why: plan.why }
  if (!plan.enoughDisk)
    return { due: false, why: `needs ${plan.neededDisk} bytes free beside the store, has ${plan.freeDisk}` }
  return { due: true, why: plan.why }
}

/** How many handles this process has on the store's files: `storeHolders` sees only other processes. */
const handlesHere = (path: string): number => {
  if (process.platform !== "linux") return 0
  const wanted = new Set(
    STORE_PARTS.map((suffix) => `${path}${suffix}`)
      .filter(existsSync)
      .map((file) => realpathSync(file)),
  )
  try {
    return readdirSync("/proc/self/fd").filter((fd) => {
      try {
        return wanted.has(readlinkSync(`/proc/self/fd/${fd}`))
      } catch {
        return false
      }
    }).length
  } catch {
    return 0
  }
}

const refuseHeldHere = (path: string, own: number) => {
  if (handlesHere(path) > own)
    throw new CliError("validation_error", "this process still has the store open; nothing was changed", {
      reason: "store.in-use",
    })
}

const refuseInUse = (path: string, command: string) => {
  const holders = storeHolders(path)
  if (holders === undefined) {
    throw new CliError(
      "validation_error",
      `this system${process.platform === "win32" ? " (Windows)" : ""} cannot say which processes have the store ` +
        "open, and a compact needs to know — nothing was changed",
      { reason: "store.in-use" },
    )
  }
  if (holders.length > 0) {
    throw new CliError(
      "validation_error",
      `the store is open in ${holders.map(({ pid, name }) => `${name} (process ${pid})`).join(", ")} — stop it ` +
        `(a serve: \`${command} <profile> server stop\`, or the other CLI's), then compact; a running serve compacts ` +
        "on its own at night",
      { reason: "store.in-use" },
    )
  }
}

const busy = () =>
  new CliError("conflict", "a write to the store is under way — try again in a moment", { reason: "store.busy" })

const removeParts = (base: string) => {
  for (const suffix of STORE_PARTS) rmSync(`${base}${suffix}`, { force: true })
}

const sameFile = (a: string, b: string) => {
  const one = statSync(a, { throwIfNoEntry: false })
  const two = statSync(b, { throwIfNoEntry: false })
  return one !== undefined && two !== undefined && one.ino === two.ino && one.dev === two.dev
}

export interface CompactResult {
  path: string
  bytesBefore: number
  bytesAfter: number
  pagesBefore: number
  pagesAfter: number
  seconds: number
  /** The store as it was, when `keep` asked for it; otherwise deleted once the new file opened. */
  keptAt: string | null
}

export interface CompactOptions {
  /** The CLI's command, named in messages and in the mark. */
  tool: string
  keep?: boolean
  /** How long the write lock is waited for before `store.busy`. */
  waitMs?: number
  now?: () => number
  note?: (text: string) => void
  diskFree?: (folder: string) => number
  /** A test's points inside the run: with the write lock held, and between the swap's renames. */
  hooks?: { locked?: () => void; swapped?: () => void }
}

/**
 * Copies the store into a new file without its free pages and with each table's pages in order (`VACUUM INTO`), checks
 * the copy, and puts it in place. The write lock is held from before the copy until after the swap, so a write either
 * landed before the copy or waits and fails with `store.busy`; and nobody else may have the file open, since a
 * connection opened before the swap would keep writing to the file set aside.
 *
 * The swap never leaves the path empty, where the next open would create a new store: the old file gets a second name
 * first (a hard link), then the copy is renamed over the path in one step, then its journal files move aside. Their
 * journal is empty (checkpointed under the lock), so a run that stops between any two steps leaves a store that opens.
 */
export const compactStore = async (
  path: string,
  { tool, keep = false, waitMs = 1_000, now = Date.now, note = () => {}, diskFree, hooks = {} }: CompactOptions,
): Promise<CompactResult> => {
  if (!existsSync(path)) throw new CliError("not_found", `no store at ${path}`)
  const started = now()
  refuseInUse(path, tool)
  refuseHeldHere(path, 0)
  const plan = await compactPlan(path, diskFree ? { diskFree } : {})
  if (!plan.enoughDisk) {
    throw new CliError(
      "validation_error",
      `compacting needs ${gib(plan.neededDisk)} free beside the store, and ${dirname(path)} has ${gib(plan.freeDisk)} — ` +
        "free some space; nothing was changed",
      { reason: "store.low-disk", needed: plan.neededDisk, free: plan.freeDisk },
    )
  }
  const copy = copyPath(path)
  const kept = keptPath(path)
  // A copy kept by `keep` is given up here too: one is kept at a time, the newest.
  removeParts(copy)
  removeParts(kept)

  const lock = await openFile(path)
  let locked = false
  let own = 0
  try {
    lock.exec(`PRAGMA busy_timeout = ${waitMs}`)
    try {
      lock.exec("PRAGMA wal_checkpoint(TRUNCATE)")
      lock.exec("BEGIN IMMEDIATE")
      locked = true
    } catch {
      throw busy()
    }
    // Nothing can append while the lock is held. A log with frames left beside the new file by a run that stopped
    // mid-swap would be replayed into it.
    if (bytesOf(`${path}-wal`) > 0) throw busy()
    hooks.locked?.()

    note(`copying ${gib(plan.expectedBytes)} into ${copy}`)
    writeFileSync(copy, "", { flag: "wx", mode: 0o600 })
    try {
      const reader = await openFile(path)
      try {
        reader.prepare("VACUUM INTO ?").run(copy)
      } finally {
        reader.close()
      }
      // Counted after the reader: SQLite keeps a closed connection's handles while another one in this process holds
      // the lock, and the copy ran without yielding, so nothing else here could open the store meanwhile.
      own = handlesHere(path)
      note("checking the copy")
      await checkCopy(copy)
      refuseInUse(path, tool)
      refuseHeldHere(path, own)

      removeParts(kept)
      try {
        linkSync(path, kept)
      } catch (error) {
        throw new CliError(
          "validation_error",
          `the store's folder cannot give a file a second name (${messageOf(error)}), which the swap needs — ` +
            "nothing was changed",
          { reason: "store.compact-failed" },
        )
      }
      try {
        renameSync(copy, path)
      } catch (error) {
        rmSync(kept)
        throw error
      }
    } catch (error) {
      removeParts(copy)
      throw error
    }
    hooks.swapped?.()
    // The index first: a -shm left without its -wal reads as a lost journal at the next open.
    for (const suffix of ["-shm", "-wal"])
      if (existsSync(`${path}${suffix}`)) renameSync(`${path}${suffix}`, `${kept}${suffix}`)
  } finally {
    if (locked) {
      try {
        lock.exec("ROLLBACK")
      } catch {}
    }
    lock.close()
  }

  const opened = await openCache(path)
  let pagesAfter: number
  try {
    pagesAfter = Number(opened.prepare("PRAGMA page_count").get()?.page_count ?? 0)
  } catch (error) {
    throw new CliError(
      "validation_error",
      `the compacted store does not open (${messageOf(error)}); the store as it was is kept at ${kept}`,
      { reason: "store.compact-failed" },
    )
  } finally {
    opened.close()
  }
  if (!keep) removeParts(kept)
  const seconds = Math.round((now() - started) / 100) / 10
  const bytesAfter = bytesOf(path) + bytesOf(`${path}-wal`)
  const mark: CompactMark = {
    at: new Date(now()).toISOString(),
    tool,
    bytes_before: plan.bytes,
    bytes_after: bytesAfter,
    pages_after: pagesAfter,
    seconds,
  }
  writeFileSync(compactMarkPath(path), `${JSON.stringify(mark, null, 2)}\n`, { mode: 0o600 })
  return {
    path,
    bytesBefore: plan.bytes,
    bytesAfter,
    pagesBefore: plan.pages,
    pagesAfter,
    seconds,
    keptAt: keep ? kept : null,
  }
}

/** In WAL mode, as the store is everywhere else: `VACUUM INTO` writes a file in rollback-journal mode. */
const checkCopy = async (copy: string) => {
  let database: CacheDatabase | undefined
  try {
    database = await openFile(copy)
    const result = database
      .prepare("PRAGMA quick_check(5)")
      .all()
      .map((row) => String(row.quick_check))
    if (result.length !== 1 || result[0] !== "ok") throw new Error(result.join("; "))
    database.exec("PRAGMA journal_mode = WAL")
  } catch (error) {
    throw new CliError(
      "validation_error",
      `the compacted copy did not pass its check (${messageOf(error)}), so the store was left as it was`,
      { reason: "store.compact-failed" },
    )
  } finally {
    database?.close()
  }
}

const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(2)} GB`

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))
