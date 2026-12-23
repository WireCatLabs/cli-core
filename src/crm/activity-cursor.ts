import type { MessageStore } from "../store/store.js"
import type { AccountKey } from "../store/types.js"

export const ACTIVITIES = "crm:activities"
/** A first read goes this far back: older calls and e-mails rarely matter, and a busy portal holds years of them. */
export const ACTIVITY_DAYS = 90

interface ActivityCursor {
  since: number
  page?: string
  newest: number
  /**
   * Where the read stood when a kind first failed: an activity on a row that kind did not bring was left out as on no
   * kept record, so the first run with every kind read goes back to here.
   */
  missed?: number
}

const parsed = (value: string | undefined): ActivityCursor | undefined => {
  try {
    const cursor = value === undefined ? undefined : (JSON.parse(value) as ActivityCursor)
    return typeof cursor?.since === "number" ? cursor : undefined
  } catch {
    return undefined
  }
}

/** Where this run reads the activities from; `failed` when it could not read one of the kinds they are on. */
export const activityCursorOf = async (
  store: MessageStore,
  account: AccountKey,
  now: number,
  failed: boolean,
): Promise<ActivityCursor> => {
  const cursor = parsed((await store.sync.syncState(account, ACTIVITIES))?.value) ?? {
    since: now - ACTIVITY_DAYS * 86_400_000,
    newest: 0,
  }
  if (failed) return { ...cursor, missed: cursor.missed ?? cursor.since }
  return cursor.missed === undefined ? cursor : { since: cursor.missed, newest: 0 }
}

/** The next read starts over: rows the copy did not keep may now arrive, and their activities were left out. */
export const restartActivities = (store: MessageStore, account: AccountKey): Promise<void> =>
  store.sync.setSyncState(account, ACTIVITIES, "")
