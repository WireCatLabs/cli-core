import { constants, copyFileSync, existsSync, linkSync, renameSync, rmSync, statSync } from "node:fs"

/** A store's file, its write-ahead log and the log's index. */
export const STORE_PARTS = ["", "-wal", "-shm"]

export const removeParts = (base: string): void => {
  for (const suffix of STORE_PARTS) rmSync(`${base}${suffix}`, { force: true })
}

const framesIn = (path: string): boolean => (statSync(`${path}-wal`, { throwIfNoEntry: false })?.size ?? 0) > 0

const giveSecondName = (from: string, to: string): void => {
  try {
    linkSync(from, to)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw error
    // A filesystem without hard links (exFAT, some network shares).
    try {
      copyFileSync(from, to, constants.COPYFILE_EXCL)
    } catch (failed) {
      rmSync(to, { force: true })
      throw failed
    }
  }
}

/**
 * Puts the store at `incoming`, closed and with no log of its own, in place of the one at `path`, which stays whole at
 * `kept`; `null` lets it go. The path is never empty, where the next open would create a new store: the old file gets
 * a second name, then the new one is renamed over the path in one step. A run stopped between any two steps leaves a
 * store that opens at the path.
 *
 * The caller holds the write lock with the log folded in, so nothing is written meanwhile. A damaged store's log may
 * still hold frames, which SQLite would replay into the new file: that log goes to `kept` before the rename.
 */
export const swapStore = (
  incoming: string,
  path: string,
  kept: string | null,
  step: (done: "kept" | "swapped") => void = () => {},
): void => {
  if (framesIn(incoming)) throw new Error(`${incoming} still has a write-ahead log, so it is not whole on its own`)
  try {
    if (kept !== null) giveSecondName(path, kept)
    if (framesIn(path)) {
      if (kept !== null) giveSecondName(`${path}-wal`, `${kept}-wal`)
      // The index first: a -shm left without its -wal reads as a lost journal at the next open.
      for (const suffix of ["-shm", "-wal"]) rmSync(`${path}${suffix}`, { force: true })
    }
  } catch (error) {
    if (kept !== null) removeParts(kept)
    throw error
  }
  step("kept")
  renameSync(incoming, path)
  step("swapped")
  for (const suffix of ["-shm", "-wal"]) {
    if (kept === null) rmSync(`${path}${suffix}`, { force: true })
    else if (existsSync(`${path}${suffix}`)) renameSync(`${path}${suffix}`, `${kept}${suffix}`)
    rmSync(`${incoming}${suffix}`, { force: true })
  }
}
