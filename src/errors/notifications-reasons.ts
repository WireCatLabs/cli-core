import { type Entry, validation } from "./sftp-reasons.js"

/** Notifications and their rules (`notifications`, `notifications rules`). */
export const NOTIFICATIONS: Entry[] = [
  [
    "notifications.owner-only",
    "permission_error",
    "only the owner changes notification rules or marks notices, not an agent",
  ],
  ["notifications.not-found", "not_found", "there is no notification by that id; they are kept 30 days"],
  ["notifications.rule-not-found", "not_found", "there is no notification rule by that name"],
  validation("notifications.rule-invalid", "the notification rule has a wrong or missing field; nothing was saved"),
  ["notifications.rule-exists", "conflict", "a notification rule by that name exists already"],
  ["notifications.rule-shipped", "conflict", "a shipped rule cannot be removed; switch it off instead"],
  [
    "notifications.nothing-failed",
    "conflict",
    "the notification failed on no route, so there is nothing to send again",
  ],
]

export const NOTIFICATIONS_DETAILS: Record<string, readonly string[]> = {
  "notifications.not-found": ["id"],
  "notifications.rule-not-found": ["rule"],
  "notifications.rule-invalid": ["rule", "problems", "fix"],
  "notifications.rule-exists": ["rule"],
  "notifications.rule-shipped": ["rule"],
  "notifications.nothing-failed": ["id"],
}
