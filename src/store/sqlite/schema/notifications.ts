import { check, index, integer, sql, sqliteTable, text } from "../drizzle/core.js"

/** The owner's rules that turn system events into notifications; the shipped ones live in code until changed. */
export const notificationRules = sqliteTable(
  "notification_rules",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    name: text("name").notNull().unique(),
    body: text("body").notNull(),
    enabled: integer("enabled").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    updatedBy: text("updated_by").notNull(),
  },
  () => [check("notification_rules_body_json", sql`"body" IS NULL OR json_valid("body")`)],
)

/** What the owner is told: from an event by a rule, or straight from a feature such as a schedule. */
export const notifications = sqliteTable(
  "notifications",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    rule: text("rule"),
    eventSeq: integer("event_seq"),
    key: text("key").notNull(),
    level: text("level").notNull(),
    tool: text("tool").notNull(),
    profile: text("profile"),
    subject: text("subject"),
    title: text("title"),
    body: text("body"),
    createdAt: integer("created_at").notNull(),
    readAt: integer("read_at"),
  },
  (table) => [
    index("notifications_by_created_at").on(table.createdAt),
    index("notifications_by_rule_subject_created_at").on(table.rule, table.subject, table.createdAt),
  ],
)

/** One channel's try at one notification: pending, sent, failed, held (quiet hours, rate) or suppressed. */
export const notificationDeliveries = sqliteTable(
  "notification_deliveries",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    notificationId: integer("notification_id")
      .notNull()
      .references(() => notifications.id, { onDelete: "cascade" }),
    route: text("route").notNull(),
    status: text("status").notNull(),
    attempts: integer("attempts").notNull().default(0),
    nextAt: integer("next_at"),
    errorCode: text("error_code"),
    sentAt: integer("sent_at"),
  },
  (table) => [
    index("notification_deliveries_by_status_next_at").on(table.status, table.nextAt),
    index("notification_deliveries_by_notification_id").on(table.notificationId),
  ],
)
