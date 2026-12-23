import { existsSync, realpathSync } from "node:fs"
import { CliError } from "@wirecat/cli-base"
import { holdersOf } from "../../background/processes.js"
import type { AppIdentity } from "../../ports/app.js"
import { openCache } from "../../store/open.js"
import { STORE_PARTS } from "../../store/swap.js"

const STORE_LOCK_WAIT_MS = 1_000

/**
 * No other process has the file open, no write is under way, and the write-ahead log is folded in,
 * so the file set aside is whole on its own. In WAL mode SQLite cannot say who has the file open —
 * `EXCLUSIVE` behaves as `IMMEDIATE` — so that is asked of the system.
 *
 * The write lock is held while `work` runs, so a write waits instead of landing in a file about to be replaced.
 * `work` asks again who has the file open just before it replaces it: a process that opened it meanwhile would go on
 * writing to the old one.
 */
export const quiesced = async (
  path: string,
  { app: { command } }: { app: AppIdentity },
  then: string,
  warn: (message: string) => void,
  waitMs = STORE_LOCK_WAIT_MS,
  work: (refuseHolders: () => void) => Promise<void> = async () => {},
) => {
  const holdersNow = () =>
    holdersOf(
      STORE_PARTS.map((suffix) => `${path}${suffix}`)
        .filter((file) => existsSync(file))
        .map((file) => realpathSync(file)),
    )
  const refuse = (holders = holdersNow()) => {
    if (holders && holders.length > 0)
      throw new CliError(
        "validation_error",
        `the store is open in process ${holders.join(", ")} — stop it first (a serve: \`${command} <profile> server stop\`, ` +
          `or the other CLI's; an mcp: its client), then ${then}`,
      )
    return holders
  }
  if (refuse() === undefined)
    warn(`this system cannot say which processes have the store open — restart every running serve and mcp after this`)
  const database = await openCache(path)
  try {
    database.exec(`PRAGMA busy_timeout = ${waitMs}`)
    database.exec("PRAGMA wal_checkpoint(TRUNCATE)")
    try {
      database.exec("BEGIN IMMEDIATE")
    } catch {
      throw new CliError("validation_error", "a write to the store is under way — try again in a moment")
    }
    try {
      await work(() => void refuse())
    } finally {
      database.exec("ROLLBACK")
    }
  } finally {
    database.close()
  }
}
