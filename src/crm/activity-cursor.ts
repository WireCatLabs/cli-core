import type { CrmItem } from "../domain/crm.js"
import type { DealKind } from "../domain/deals.js"
import type { MessageStore } from "../store/store.js"
import type { AccountKey } from "../store/types.js"

export const ACTIVITIES = "crm:activities"
/** A first read goes this far back: older calls and e-mails rarely matter, and a busy portal holds years of them. */
export const ACTIVITY_DAYS = 90
const DAY = 86_400_000

interface ActivityCursor {
  since: number
  page?: string
  newest: number
  /**
   * Where the read stood when a kind first failed: an activity on a row that kind did not bring was left out as on no
   * kept record, so the first run with every kind read goes back to here.
   */
  missed?: number
  /** A deal or lead older than this read entered the copy after it: its activities were left out as on no kept record. */
  late?: true
  /** When the last read of the whole `ACTIVITY_DAYS` began. */
  whole?: number
}

const parsed = (value: string | undefined): ActivityCursor | undefined => {
  try {
    const cursor = value === undefined ? undefined : (JSON.parse(value) as ActivityCursor)
    return typeof cursor?.since === "number" ? cursor : undefined
  } catch {
    return undefined
  }
}

/**
 * Where this run reads the activities from; `failed` when it could not read one of the kinds they are on. A late deal
 * starts the read over at most once a day: on a busy CRM deals change hands all day, and 90 days are many requests.
 */
export const activityCursorOf = async (
  store: MessageStore,
  account: AccountKey,
  now: number,
  failed: boolean,
): Promise<ActivityCursor> => {
  const fresh: ActivityCursor = { since: now - ACTIVITY_DAYS * DAY, newest: 0, whole: now }
  const cursor = parsed((await store.sync.syncState(account, ACTIVITIES))?.value) ?? fresh
  if (failed) return { ...cursor, missed: cursor.missed ?? cursor.since }
  if (cursor.late && cursor.page === undefined && now - (cursor.whole ?? 0) >= DAY)
    return { ...fresh, since: Math.min(fresh.since, cursor.missed ?? fresh.since) }
  if (cursor.missed === undefined) return cursor
  const { page: _, missed, ...rest } = cursor
  return { ...rest, since: missed, newest: 0 }
}

/** The round's end: the next one reads what changed after `since`. */
export const nextActivityCursor = ({ missed, late, whole }: ActivityCursor, since: number): string =>
  JSON.stringify({ since, newest: 0, missed, late, whole })

/** Called before the items are saved: marks the read late when one is older than it and not in the copy. */
export const noteLateItems = async (
  store: MessageStore,
  account: AccountKey,
  kind: DealKind,
  items: readonly CrmItem[],
): Promise<void> => {
  const cursor = parsed((await store.sync.syncState(account, ACTIVITIES))?.value)
  if (!cursor || cursor.late) return
  for (const { externalId, createdAt } of items) {
    if (createdAt != null && createdAt >= cursor.since) continue
    if ((await store.crm.refOf(account, kind, externalId)) !== null) continue
    return store.sync.setSyncState(account, ACTIVITIES, JSON.stringify({ ...cursor, late: true }))
  }
}

/** The next read starts over: rows the copy did not keep may now arrive, and their activities were left out. */
export const restartActivities = (store: MessageStore, account: AccountKey): Promise<void> =>
  store.sync.setSyncState(account, ACTIVITIES, "")
