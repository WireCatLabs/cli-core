import type { CacheDatabase, SqlValue } from "../driver.js"
import type { StoreContext } from "./open.js"
import { read, write } from "./transaction.js"

type Row = Record<string, unknown>
const DAY = 86_400_000

/** The text may name what went wrong, so it goes after 7 days; the rows, which only count, after 30. */
export const NOTIFICATION_RETENTION = { textMs: 7 * DAY, rowsMs: 30 * DAY }

/** How long a command holds the deliveries it is sending; one that dies mid-send leaves them due again after this. */
export const CLAIM_MS = 5 * 60_000

export const DELIVERY_STATUSES = ["pending", "sent", "failed", "held", "suppressed"] as const
/** @experimental */
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number]

/** @experimental */
export interface StoredDelivery {
  id: number
  notificationId: number
  route: string
  status: DeliveryStatus
  attempts: number
  nextAt: number | null
  errorCode: string | null
  sentAt: number | null
}

/** @experimental */
export interface StoredNotification {
  id: number
  rule: string | null
  eventSeq: number | null
  key: string
  level: string
  tool: string
  profile: string | null
  subject: string | null
  title: string | null
  body: string | null
  createdAt: number
  readAt: number | null
  deliveries: StoredDelivery[]
}

/** @experimental */
export interface NewNotification {
  rule?: string | null
  eventSeq?: number | null
  key: string
  level: string
  tool: string
  profile?: string | null
  subject?: string | null
  title: string
  body: string
  deliveries: {
    route: string
    status: DeliveryStatus
    nextAt?: number | null
    sentAt?: number | null
    errorCode?: string | null
    attempts?: number
  }[]
}

/** @experimental */
export interface NotificationFilter {
  /** A notification with a delivery in any of these. */
  statuses?: DeliveryStatus[]
  levels?: string[]
  rules?: string[]
  tools?: string[]
  unread?: boolean
  limit: number
  offset: number
}

/** @experimental */
export interface DeliveryChange {
  status: DeliveryStatus
  attempts?: number
  nextAt?: number | null
  errorCode?: string | null
  sentAt?: number | null
}

/** @experimental */
export interface NotificationsStore {
  create(notification: NewNotification): StoredNotification
  /** Newest first. */
  list(filter: NotificationFilter): { items: StoredNotification[]; hasMore: boolean }
  get(id: number): StoredNotification | undefined
  /** Marks unread ones read; answers how many changed. */
  markRead(ids: number[] | "all"): number
  /** The newest notification of `rule` about `subject` since `since`: a repeat within a rule's dedupe window. */
  lastOf(rule: string, subject: string | null, key: string, since: number): StoredNotification | undefined
  /** How many went out on `route` since `since`, for the hourly rate limit. */
  sentOn(route: string, since: number): number
  /** Pending and held deliveries whose time has come, oldest first, with their notification; only on `routes`. */
  due(
    now: number,
    limit: number,
    routes?: readonly string[],
  ): { delivery: StoredDelivery; notification: StoredNotification }[]
  /** Holds the deliveries about to be sent for `CLAIM_MS`; answers the ids this caller got. */
  claim(ids: readonly number[], now: number): number[]
  settle(deliveryId: number, change: DeliveryChange): void
  /** A failed delivery goes back to pending, due now; answers how many. */
  retry(notificationId: number): number
}

const deliveryOf = (row: Row): StoredDelivery => ({
  id: Number(row.id),
  notificationId: Number(row.notification_id),
  route: String(row.route),
  status: String(row.status) as DeliveryStatus,
  attempts: Number(row.attempts),
  nextAt: row.next_at == null ? null : Number(row.next_at),
  errorCode: row.error_code == null ? null : String(row.error_code),
  sentAt: row.sent_at == null ? null : Number(row.sent_at),
})

const textOrNull = (value: unknown) => (value == null ? null : String(value))

const notificationOf = (database: CacheDatabase, row: Row): StoredNotification => ({
  id: Number(row.id),
  rule: textOrNull(row.rule),
  eventSeq: row.event_seq == null ? null : Number(row.event_seq),
  key: String(row.key),
  level: String(row.level),
  tool: String(row.tool),
  profile: textOrNull(row.profile),
  subject: textOrNull(row.subject),
  title: textOrNull(row.title),
  body: textOrNull(row.body),
  createdAt: Number(row.created_at),
  readAt: row.read_at == null ? null : Number(row.read_at),
  deliveries: database
    .prepare("SELECT * FROM notification_deliveries WHERE notification_id = ? ORDER BY id")
    .all(Number(row.id))
    .map((one) => deliveryOf(one as Row)),
})

const listClause = (filter: NotificationFilter): { sql: string; values: SqlValue[] } => {
  const where: string[] = []
  const values: SqlValue[] = []
  const any = (column: string, allowed: readonly string[] | undefined) => {
    if (!allowed || allowed.length === 0) return
    where.push(`${column} IN (${allowed.map(() => "?").join(", ")})`)
    values.push(...allowed)
  }
  any("level", filter.levels)
  any("rule", filter.rules)
  any("tool", filter.tools)
  if (filter.statuses && filter.statuses.length > 0) {
    where.push(
      `id IN (SELECT notification_id FROM notification_deliveries WHERE status IN (${filter.statuses
        .map(() => "?")
        .join(", ")}))`,
    )
    values.push(...filter.statuses)
  }
  if (filter.unread !== undefined) where.push(filter.unread ? "read_at IS NULL" : "read_at IS NOT NULL")
  return { sql: where.length > 0 ? `WHERE ${where.join(" AND ")}` : "", values }
}

export const notificationsStoreOver = ({ database, now }: StoreContext): NotificationsStore => {
  const get = (id: number) => {
    const row = database.prepare("SELECT * FROM notifications WHERE id = ?").get(id)
    return row ? notificationOf(database, row as Row) : undefined
  }
  return {
    create: (notification) =>
      write(database, () => {
        const at = now()
        const id = Number(
          database
            .prepare(
              `INSERT INTO notifications (rule, event_seq, key, level, tool, profile, subject, title, body, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
            )
            .get(
              notification.rule ?? null,
              notification.eventSeq ?? null,
              notification.key,
              notification.level,
              notification.tool,
              notification.profile ?? null,
              notification.subject ?? null,
              notification.title,
              notification.body,
              at,
            )?.id,
        )
        const insert = database.prepare(
          `INSERT INTO notification_deliveries (notification_id, route, status, attempts, next_at, error_code, sent_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        for (const one of notification.deliveries)
          insert.run(
            id,
            one.route,
            one.status,
            one.attempts ?? 0,
            one.nextAt ?? null,
            one.errorCode ?? null,
            one.sentAt ?? null,
          )
        return get(id) as StoredNotification
      }),
    list: (filter) =>
      read(database, () => {
        const { sql, values } = listClause(filter)
        const rows = database
          .prepare(`SELECT * FROM notifications ${sql} ORDER BY id DESC LIMIT ? OFFSET ?`)
          .all(...values, filter.limit + 1, filter.offset)
        return {
          items: rows.slice(0, filter.limit).map((row) => notificationOf(database, row as Row)),
          hasMore: rows.length > filter.limit,
        }
      }),
    get,
    markRead: (ids) =>
      write(database, () => {
        const at = now()
        if (ids === "all")
          return database.prepare("UPDATE notifications SET read_at = ? WHERE read_at IS NULL").run(at).changes
        if (ids.length === 0) return 0
        return database
          .prepare(
            `UPDATE notifications SET read_at = ? WHERE read_at IS NULL AND id IN (${ids.map(() => "?").join(", ")})`,
          )
          .run(at, ...ids).changes
      }),
    lastOf: (rule, subject, key, since) => {
      const row = database
        .prepare(
          "SELECT * FROM notifications WHERE rule = ? AND subject IS ? AND key = ? AND created_at >= ? " +
            "ORDER BY id DESC LIMIT 1",
        )
        .get(rule, subject, key, since)
      return row ? notificationOf(database, row as Row) : undefined
    },
    sentOn: (route, since) =>
      Number(
        database
          .prepare(
            // One batched message settles its deliveries with one sent_at, so distinct times count messages.
            "SELECT count(DISTINCT sent_at) AS n FROM notification_deliveries WHERE route = ? AND status = 'sent' " +
              "AND sent_at >= ?",
          )
          .get(route, since)?.n,
      ),
    due: (at, limit, routes) => {
      const only = routes ? ` AND route IN (${routes.map(() => "?").join(", ")})` : ""
      return database
        .prepare(
          "SELECT * FROM notification_deliveries WHERE status IN ('pending', 'held') AND coalesce(next_at, 0) <= ?" +
            `${only} ORDER BY coalesce(next_at, 0), id LIMIT ?`,
        )
        .all(at, ...(routes ?? []), limit)
        .map((row) => {
          const delivery = deliveryOf(row as Row)
          return { delivery, notification: get(delivery.notificationId) as StoredNotification }
        })
    },
    claim: (ids, at) =>
      write(database, () => {
        // Only rows still due: a second command that read the same rows gets none of them.
        const take = database.prepare(
          "UPDATE notification_deliveries SET next_at = ? WHERE id = ? AND status IN ('pending', 'held') " +
            "AND coalesce(next_at, 0) <= ?",
        )
        return ids.filter((id) => take.run(at + CLAIM_MS, id, at).changes > 0)
      }),
    settle: (deliveryId, change) =>
      write(database, () => {
        const old = database.prepare("SELECT * FROM notification_deliveries WHERE id = ?").get(deliveryId)
        if (!old) return
        const was = deliveryOf(old as Row)
        database
          .prepare(
            "UPDATE notification_deliveries SET status = ?, attempts = ?, next_at = ?, error_code = ?, sent_at = ? " +
              "WHERE id = ?",
          )
          .run(
            change.status,
            change.attempts ?? was.attempts,
            change.nextAt === undefined ? was.nextAt : change.nextAt,
            change.errorCode === undefined ? was.errorCode : change.errorCode,
            change.sentAt === undefined ? was.sentAt : change.sentAt,
            deliveryId,
          )
      }),
    retry: (notificationId) =>
      write(
        database,
        () =>
          database
            .prepare(
              "UPDATE notification_deliveries SET status = 'pending', attempts = 0, next_at = ?, error_code = NULL " +
                "WHERE notification_id = ? AND status = 'failed'",
            )
            .run(now(), notificationId).changes,
      ),
  }
}

/** Inside the daily log pruning: the text first, then the rows with their deliveries. */
export const pruneNotifications = (database: CacheDatabase, now: number): number => {
  if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'notifications'").get()) return 0
  database
    .prepare(
      "UPDATE notifications SET title = NULL, body = NULL WHERE created_at < ? AND (title IS NOT NULL OR body IS NOT NULL)",
    )
    .run(now - NOTIFICATION_RETENTION.textMs)
  return database.prepare("DELETE FROM notifications WHERE created_at < ?").run(now - NOTIFICATION_RETENTION.rowsMs)
    .changes
}

/** A notification rule as the store keeps it; `body` is checked by the caller (`src/notifications/rule.ts`). */
export interface StoredNotificationRule {
  id: number
  name: string
  body: Record<string, unknown>
  enabled: boolean
  createdAt: number
  updatedAt: number
  updatedBy: string
}

/** @experimental */
export interface NotificationRulesStore {
  list(): StoredNotificationRule[]
  get(name: string): StoredNotificationRule | undefined
  /** Creates the rule, or replaces the one of that name. */
  save(rule: { name: string; body: Record<string, unknown>; enabled: boolean }, by: string): StoredNotificationRule
  remove(name: string): boolean
}

const ruleOf = (row: Row): StoredNotificationRule => ({
  id: Number(row.id),
  name: String(row.name),
  body: JSON.parse(String(row.body)) as Record<string, unknown>,
  enabled: Number(row.enabled) === 1,
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
  updatedBy: String(row.updated_by),
})

export const notificationRulesOver = ({ database, now }: StoreContext): NotificationRulesStore => ({
  list: () =>
    database
      .prepare("SELECT * FROM notification_rules ORDER BY id")
      .all()
      .map((row) => ruleOf(row as Row)),
  get: (name) => {
    const row = database.prepare("SELECT * FROM notification_rules WHERE name = ?").get(name)
    return row ? ruleOf(row as Row) : undefined
  },
  save: (rule, by) => {
    const at = now()
    return ruleOf(
      database
        .prepare(
          `INSERT INTO notification_rules (name, body, enabled, created_at, updated_at, updated_by)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (name) DO UPDATE SET body = excluded.body, enabled = excluded.enabled,
               updated_at = excluded.updated_at, updated_by = excluded.updated_by
             RETURNING *`,
        )
        .get(rule.name, JSON.stringify(rule.body), rule.enabled ? 1 : 0, at, at, by) as Row,
    )
  },
  remove: (name) => database.prepare("DELETE FROM notification_rules WHERE name = ?").run(name).changes > 0,
})
