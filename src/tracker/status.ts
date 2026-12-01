import { type Progress, progressLine, progressOf } from "../background/checkpoints.js"
import { TRACKER_KINDS, type TrackerKind } from "../domain/tracker.js"
import type { MessageStore } from "../store/store.js"
import type { AccountKey } from "../store/types.js"
import { parsed, type RoundCursor } from "../sync/rounds.js"
import { trackerCursorName } from "./sync.js"

export interface TrackerRoundStatus extends Progress {
  kind: TrackerKind
  /** The container of a scoped kind's round. */
  scope: string | null
  /** The round in progress: `full` or `changes`; `null` between rounds. */
  round: "full" | "changes" | null
  line: string
}

/**
 * Each round the account's syncs have kept, in the WC-LIFE-14 shape: `done` is the kind's rows not deleted, archived
 * ones too (in the container, for a scoped one), `total` is null since a tracker does not say how many it holds, `state` is `partial` while a round
 * stopped before its last page, and `cursor_age_ms` growing on a `partial` one means nothing is moving it.
 */
export const trackerStatus = async (
  store: MessageStore,
  account: AccountKey,
  { profile, now = Date.now() }: { profile: string; now?: number },
): Promise<TrackerRoundStatus[]> => {
  const kept = parsed<{ v: 1; read: string[] }>((await store.sync.syncState(account, "tracker:scopes"))?.value)
  const rounds: { kind: TrackerKind; scope?: string }[] = TRACKER_KINDS.flatMap((kind) => [
    { kind },
    ...(kept?.read ?? []).map((scope) => ({ kind, scope })),
  ])
  const items: TrackerRoundStatus[] = []
  for (const { kind, scope } of rounds) {
    const saved = await store.sync.syncState(account, trackerCursorName(kind, scope))
    const cursor = parsed<RoundCursor>(saved?.value)
    if (!cursor) continue
    const progress = progressOf({
      job: `tracker ${scope === undefined ? kind : `${kind} ${scope}`}`,
      profile,
      done: await store.tracker.count(account, kind, scope),
      complete: cursor.round === null,
      ...(saved?.at ? { updatedAt: new Date(saved.at).toISOString() } : {}),
      now: new Date(now),
    })
    items.push({
      kind,
      scope: scope ?? null,
      round: cursor.round ? (cursor.round.from === null ? "full" : "changes") : null,
      ...progress,
      line: progressLine(progress),
    })
  }
  return items
}
