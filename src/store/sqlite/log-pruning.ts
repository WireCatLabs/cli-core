import type { CacheDatabase } from "../driver.js"
import { pruneNotifications } from "./notifications.js"
import { pruneSystemEvents } from "./system-events.js"
import { assertOutsideWrite, letWaitersIn, write } from "./transaction.js"

const DAY = 86_400_000
const PRUNE_BATCH = 1_000
const SETTING = "logs_pruned_at"

/** How long the logs that only grow keep what they hold. Member-list reads stay: retention is computed from them. */
export const LOG_RETENTION = { agentActionsMs: 90 * DAY, botUpdatePayloadsMs: 30 * DAY }

/** A handled bot update keeps its row, so a redelivery is still recognised; only the payload goes, as JSON `null`. */
export const pruneLogs = (
  database: CacheDatabase,
  now: number,
): { agentActions: number; botUpdatePayloads: number; systemEvents: number; notifications: number } => {
  assertOutsideWrite(database)
  // The first prune of a store that kept every row for months changes all of them: a write each, a batch at a time.
  let agentActions = 0
  const agedActions = database.prepare(
    "DELETE FROM agent_actions WHERE id IN (SELECT id FROM agent_actions WHERE started_at < ? LIMIT ?)",
  )
  for (let changed = PRUNE_BATCH; changed === PRUNE_BATCH; letWaitersIn()) {
    changed = write(database, () => agedActions.run(now - LOG_RETENTION.agentActionsMs, PRUNE_BATCH).changes)
    agentActions += changed
  }
  // No index leads to `handled_at`, so the aged rows are read by id without the lock and checked again under it.
  let botUpdatePayloads = 0
  const handledBefore = now - LOG_RETENTION.botUpdatePayloadsMs
  const agedUpdates = database.prepare(
    "SELECT id FROM bot_updates WHERE id > ? AND handled_at < ? AND payload <> 'null' ORDER BY id LIMIT ?",
  )
  const clear = database.prepare(
    "UPDATE bot_updates SET payload = 'null' WHERE id IN (SELECT value FROM json_each(?)) AND handled_at < ? AND payload <> 'null'",
  )
  for (let after = 0; ; letWaitersIn()) {
    const ids = agedUpdates.all(after, handledBefore, PRUNE_BATCH).map(({ id }) => Number(id))
    if (ids.length === 0) break
    botUpdatePayloads += write(database, () => clear.run(JSON.stringify(ids), handledBefore).changes)
    after = ids.at(-1) as number
  }
  return write(database, () => {
    const systemEvents = pruneSystemEvents(database, now)
    const notifications = pruneNotifications(database, now)
    database
      .prepare("INSERT OR REPLACE INTO store_settings (key, value, at) VALUES (?, ?, ?)")
      .run(SETTING, String(now), now)
    return { agentActions, botUpdatePayloads, systemEvents, notifications }
  })
}

/**
 * Prunes when a day has passed since the last run in any process; between runs a call costs one comparison.
 * Called on open and after each write to a growing log, so a long-running `serve` prunes too.
 */
export const logPruner = (database: CacheDatabase, now: () => number): (() => void) => {
  let due: number | undefined
  return () => {
    const at = now()
    if (due === undefined) {
      const row = database.prepare("SELECT value FROM store_settings WHERE key = ?").get(SETTING)
      due = (row ? Number(row.value) : 0) + DAY
    }
    if (at < due) return
    pruneLogs(database, at)
    due = at + DAY
  }
}
