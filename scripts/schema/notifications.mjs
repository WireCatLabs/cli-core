import { c, fk, id, ts } from "./columns.mjs"

/** What the owner is told, and how each channel's try went (store version 89). */
export const notificationTables = [
  {
    name: "notification_rules",
    doc: "A rule of the owner that turns system events into notifications: which events (a query over `system_events`), the channels, quiet hours and how long a repeat stays quiet. The shipped rules live in code; a row of the same name replaces one.",
    cols: [
      id(),
      c("name", "text", { notnull: true, unique: true, note: "the owner's name for it" }),
      c("body", "text", {
        notnull: true,
        note: "JSON: `match` (the query), `to` (routes), `quiet_hours`, `bypass_quiet`, `dedupe`",
      }),
      c("enabled", "integer", { notnull: true, note: "0: kept, not used" }),
      ...ts(),
      c("updated_by", "text", { notnull: true, note: "the program that saved it last" }),
    ],
  },
  {
    name: "notifications",
    doc: "What the owner is told: made from a system event by a rule, or straight by a feature such as a schedule. The text is nulled after 7 days and the row goes after 30.",
    cols: [
      id(),
      c("rule", "text", { note: "the rule's name; null when a feature made it" }),
      c("event_seq", "integer", { note: "the system event it came from, when one did" }),
      c("key", "text", { notnull: true, note: "the template key: `event/auth.expired`, `notice/schedule-failed`" }),
      c("level", "text", { notnull: true, note: "`info`, `notice`, `warning` or `error`" }),
      c("tool", "text", { notnull: true, note: "the CLI the event or the feature was in" }),
      c("profile", "text"),
      c("subject", "text", { note: "a ref: `account:3`, `schedule:morning`" }),
      c("title", "text", { note: "rendered on this computer; nulled by retention" }),
      c("body", "text", { note: "rendered on this computer; nulled by retention" }),
      c("created_at", "integer", { notnull: true }),
      c("read_at", "integer", { note: "when the owner marked it read" }),
    ],
    keys: ["INDEX (created_at)", "INDEX (rule, subject, created_at)"],
  },
  {
    name: "notification_deliveries",
    doc: "One channel's try at one notification. A channel that leaves the computer is sent only by a run that is neither an agent's call nor read-only.",
    cols: [
      id(),
      fk("notification_id", "notifications", { notnull: true, note: "deleted with the notification" }),
      c("route", "text", {
        notnull: true,
        note: "`os`, `desktop`, `telegram-bot:<profile>/<chat>`, `email:<profile>/<address>`",
      }),
      c("status", "text", { notnull: true, note: "`pending`, `sent`, `failed`, `held` or `suppressed`" }),
      c("attempts", "integer", { notnull: true, note: "tries so far" }),
      c("next_at", "integer", { note: "when a pending or held one is tried next" }),
      c("error_code", "text", { note: "the error code and reason of the last failed try, never its message" }),
      c("sent_at", "integer"),
    ],
    keys: ["INDEX (status, next_at)", "INDEX (notification_id)"],
  },
]
