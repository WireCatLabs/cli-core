import { closeSync, openSync, readFileSync, rmSync, statSync } from "node:fs"

/** The guard is held for two file operations; one this old was left by a process that died between them. */
const GUARD_STALE_MS = 5_000

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code

const ageOf = (path: string): number => {
  try {
    return Date.now() - statSync(path).mtimeMs
  } catch {
    return 0
  }
}

/**
 * Removes the lock file at `path` if `stale` says so of what it holds now. Every lock file that is taken over goes
 * through here: two processes that both saw the dead holder's lock and each removed "it" removed the first one's new
 * lock, and both held it. `<path>.takeover` lets one process look and remove at a time, and the holder of a stale lock
 * is gone, so what was looked at is what is removed.
 *
 * It takes nothing: the caller then creates the lock as it always does, and may lose it to another. A guard left by a
 * crash holds takeovers up for 5 s, and only then can two processes meet again.
 */
export const clearStaleLock = (path: string, stale: (text: string, writtenAt: number) => boolean): void => {
  const guard = `${path}.takeover`
  try {
    closeSync(openSync(guard, "wx", 0o600))
  } catch (error) {
    if (codeOf(error) !== "EEXIST") throw error
    if (ageOf(guard) > GUARD_STALE_MS) rmSync(guard, { force: true })
    return
  }
  try {
    let text = ""
    try {
      text = readFileSync(path, "utf8")
    } catch (error) {
      // Gone already: what appears here now is another process's new lock.
      if (codeOf(error) === "ENOENT") return
    }
    if (stale(text, statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? Date.now())) rmSync(path, { force: true })
  } finally {
    rmSync(guard, { force: true })
  }
}
