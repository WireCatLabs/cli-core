import { type Progress, progressLine, progressOf } from "../background/checkpoints.js"
import type { MessageStore } from "../store/store.js"
import type { AccountKey } from "../store/types.js"
import { parsed, type RoundCursor } from "../sync/rounds.js"
import { codeCursorName } from "./sync.js"

/** The code host's own words for what `status` counts: gthb says pull requests and commits. */
export interface CodeStatusWords {
  changes: string
  revisions: string
}

export interface CodeRepositoryStatus extends Progress {
  /** `owner/name` as the host names it. */
  repository: string
  /** Commits held, on every branch and in every change. */
  revisions: number
  /** Reads the next sync still has to make here: a change's parts, a stretch of history, a commit's files. */
  queued: number
  given_up: number
  line: string
}

const totalsName = (repository: string) => `code:totals:${repository}`

/**
 * The host's own count of a repository's changes, read by the CLI before a first sync (GitHub's `totalCount`), so
 * `status` says how many of them the copy holds: `150 of 260`. `null` forgets it.
 */
export const saveCodeTotals = async (
  store: MessageStore,
  account: AccountKey,
  repository: string,
  totals: { changes: number } | null,
): Promise<void> =>
  store.sync.applyDelta(account, {
    state: { [totalsName(repository)]: totals === null ? "null" : JSON.stringify({ v: 1, ...totals }) },
  })

/**
 * Each repository the code sync holds, in the WC-LIFE-14 shape: `done` is the changes held, `total` the count the CLI
 * saved, `updated_at` when the changes were last saved, and `state` is `complete` once no read waits and the history
 * reached its floor, as the sync's own report says. It reads the store alone, so a `status` beside a running sync
 * shows the counts move.
 */
export const codeStatus = async (
  store: MessageStore,
  account: AccountKey,
  { profile, words, now = Date.now() }: { profile: string; words: CodeStatusWords; now?: number },
): Promise<CodeRepositoryStatus[]> => {
  const items: CodeRepositoryStatus[] = []
  for (const queue of await store.code.queueCounts(account)) {
    const held = await store.code.repository(account, queue.repository)
    if (!held || held.deletedAt !== null || held.status !== "active") continue
    const changes = await store.code.count(account, "changes", queue.repository)
    const revisions = await store.code.count(account, "revisions", queue.repository)
    const total = parsed<{ v: 1; changes?: number }>(
      (await store.sync.syncState(account, totalsName(queue.repository)))?.value,
    )?.changes
    const saved = await store.sync.syncState(account, codeCursorName("changes", queue.repository))
    const walking = parsed<RoundCursor>(saved?.value)?.round
    const progress = progressOf({
      job: `code ${held.record.fullName} ${words.changes}`,
      profile,
      done: changes,
      // A change opened since the count was read must not make the copy look more than whole.
      ...(typeof total === "number" ? { total: Math.max(total, changes) } : {}),
      complete: !walking && queue.waiting === 0 && (held.backfillDoneAt !== null || held.backfillFrom === null),
      ...(saved?.at ? { updatedAt: new Date(saved.at).toISOString() } : {}),
      now: new Date(now),
    })
    const reads = queue.waiting === 1 ? "read" : "reads"
    items.push({
      ...progress,
      repository: held.record.fullName,
      revisions,
      queued: queue.waiting,
      given_up: queue.givenUp,
      line: `${progressLine(progress)}; ${revisions.toLocaleString("en-US")} ${words.revisions}, ${queue.waiting} ${reads} queued`,
    })
  }
  return items
}
