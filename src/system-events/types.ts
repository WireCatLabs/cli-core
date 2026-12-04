export const SYSTEM_EVENT_CATEGORIES = [
  "sync",
  "schedule",
  "auth",
  "server",
  "store",
  "webhook",
  "notification",
  "audit",
] as const
export const SYSTEM_EVENT_LEVELS = ["info", "notice", "warning", "error"] as const

export type SystemEventCategory = (typeof SYSTEM_EVENT_CATEGORIES)[number]
export type SystemEventLevel = (typeof SYSTEM_EVENT_LEVELS)[number]

/**
 * What a `data` value may be. Never free text: an event leaves out message text, titles, names, addresses and URLs,
 * as run records do (`src/runs/events.ts`).
 */
export type DataKind = "code" | "count" | "ms" | "name" | "version"

export interface SystemEventType {
  type: string
  category: SystemEventCategory
  level: SystemEventLevel
  /** The keys `emit` keeps; any other is dropped. */
  data: Record<string, DataKind>
  /**
   * Seconds from a row's first time within which a repeat of its type and subject replaces it, under a new seq with
   * `count` + 1; 0 never collapses.
   */
  collapse: number
  /** Whether a notification rule may turn it into a notification (template `event/<type>`). */
  notifiable: boolean
  /** What it means, for `system-events types`. */
  description: string
}

const SYNC = { what: "name", code: "code", reason: "code", fetched: "count", chats: "count", failed: "count" } as const

/**
 * Every type there is. `emit` refuses any other, so this list is the whole truth; a CLI's own types are added here,
 * never at run time. Only what a person or an agent would act on, or what explains a later problem: about 200 rows
 * on a normal day.
 */
export const SYSTEM_EVENT_TYPES: readonly SystemEventType[] = [
  {
    type: "sync.started",
    category: "sync",
    level: "info",
    data: { what: "name" },
    collapse: 60,
    notifiable: false,
    description: "a sync command or a serve's catch-up began copying from the service",
  },
  {
    type: "sync.finished",
    category: "sync",
    level: "info",
    data: { ...SYNC, ms: "ms" },
    collapse: 60,
    notifiable: false,
    description: "a sync ended; counts of what it copied, how long it took",
  },
  {
    type: "sync.failed",
    category: "sync",
    level: "error",
    data: { ...SYNC, ms: "ms" },
    collapse: 3600,
    notifiable: true,
    description: "a sync stopped on an error; `code` and `reason` say which",
  },
  {
    type: "auth.expired",
    category: "auth",
    level: "error",
    data: { code: "code", reason: "code" },
    collapse: 3600,
    notifiable: true,
    description: "the service refused a sign-in this computer held; nothing syncs until the owner signs in again",
  },
  {
    type: "schedule.finished",
    category: "schedule",
    level: "info",
    data: { schedule: "name", exit: "count", ms: "ms" },
    collapse: 0,
    notifiable: false,
    description: "a scheduled run ended well",
  },
  {
    type: "schedule.failed",
    category: "schedule",
    level: "error",
    data: { schedule: "name", exit: "count", code: "code", ms: "ms" },
    collapse: 3600,
    notifiable: true,
    description: "a scheduled run failed; `exit` is its exit code",
  },
  {
    type: "server.started",
    category: "server",
    level: "notice",
    data: { version: "version" },
    collapse: 0,
    notifiable: false,
    description: "a serve began listening for a profile",
  },
  {
    type: "server.stopped",
    category: "server",
    level: "notice",
    data: { version: "version", code: "code", ms: "ms" },
    collapse: 0,
    notifiable: false,
    description: "a serve stopped; `code` says why when it did not stop on request",
  },
  {
    type: "store.migrated",
    category: "store",
    level: "notice",
    data: { from: "count", to: "count" },
    collapse: 0,
    notifiable: false,
    description: "the store was brought to a newer schema; a reader holding rows may reload them",
  },
  {
    type: "store.reset",
    category: "store",
    level: "notice",
    data: { schema: "count" },
    collapse: 0,
    notifiable: false,
    description: "the store was replaced by an empty one; every reader starts again",
  },
  {
    type: "store.restored",
    category: "store",
    level: "notice",
    data: { schema: "count" },
    collapse: 0,
    notifiable: false,
    description: "a backup was put in place of the store; every reader starts again",
  },
  {
    type: "events.flooded",
    category: "store",
    level: "warning",
    data: { type: "name", rows: "count" },
    collapse: 86_400,
    notifiable: false,
    description: "one type wrote over 1,000 rows in a day; it keeps collapsing into its last row until the day passes",
  },
  {
    type: "notification.failed",
    category: "notification",
    level: "warning",
    data: { notification: "count", route: "code", code: "code", attempts: "count" },
    collapse: 3600,
    notifiable: true,
    description:
      "a notification could not be sent by any of its routes after its retries; `route` is the kind, such as email",
  },
]

const BY_TYPE = new Map(SYSTEM_EVENT_TYPES.map((entry) => [entry.type, entry]))

export const systemEventType = (type: string): SystemEventType | undefined => BY_TYPE.get(type)

const CODE = /^[a-z][a-z0-9_.-]{0,63}$/
const NAME = /^[\w.:/-]{1,100}$/
const VERSION = /^\d+\.\d+\.\d+[\w.+-]{0,40}$/

const fits = (kind: DataKind, value: unknown): boolean => {
  switch (kind) {
    case "code":
      return typeof value === "string" && CODE.test(value)
    case "name":
      return typeof value === "string" && NAME.test(value)
    case "version":
      return typeof value === "string" && VERSION.test(value)
    case "count":
    case "ms":
      return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
  }
}

/** The keys the type allows, with values of their kind; anything else is dropped, never stored. */
export const allowedData = (
  entry: SystemEventType,
  data: Record<string, unknown> = {},
): Record<string, string | number> =>
  Object.fromEntries(
    Object.entries(data).filter(([key, value]) => {
      const kind = entry.data[key]
      return kind !== undefined && fits(kind, value)
    }),
  ) as Record<string, string | number>
