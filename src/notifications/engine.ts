import type { MessageStore } from "../store/message-store.js"
import type { StoredDelivery, StoredNotification } from "../store/sqlite/notifications.js"
import type { SystemEvent } from "../store/store.js"
import { systemEventType } from "../system-events/types.js"
import { dedupeMs, LOCAL_ROUTES, matches, quietUntil, rulesInForce } from "./rules.js"
import { batchNotice, eventNotice } from "./text.js"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
/** After each failed try: 1 minute, 10 minutes, 1 hour, 6 hours; then the delivery is failed. */
export const RETRY_AFTER_MS = [MINUTE, 10 * MINUTE, HOUR, 6 * HOUR] as const
/** At most this many sent an hour on one route that leaves the computer; the rest wait and go as one message. */
export const RATE_PER_HOUR = 10

export type Store = Pick<MessageStore, "notifications" | "notificationRules" | "systemEvents">

/**
 * Turns `events` into notifications by the rules in force. A rule's repeat of one type and subject within its dedupe
 * window is not told again. Every route is held to the end of the rule's quiet hours when they are on. Outside them
 * `desktop` is kept for WireCat Desktop at once, and every other route waits for `sendDue`.
 */
export const notifyEvents = (
  store: Store,
  events: readonly SystemEvent[],
  { now, language }: { now: number; language: string },
): StoredNotification[] => {
  const rules = rulesInForce(store.notificationRules.list()).filter((rule) => rule.enabled)
  const made: StoredNotification[] = []
  for (const event of events) {
    if (!systemEventType(event.type)?.notifiable) continue
    for (const rule of rules) {
      if (!matches(rule.body.filter, event)) continue
      const key = `event/${event.type}`
      const subject = event.subject ?? [event.tool, event.profile].filter(Boolean).join("/")
      if (store.notifications.lastOf(rule.name, subject, key, now - dedupeMs(rule.body))) continue
      const quiet = rule.body.bypass_quiet ? undefined : quietUntil(rule.body.quiet_hours, now)
      const text = eventNotice(event, language)
      made.push(
        store.notifications.create({
          rule: rule.name,
          eventSeq: event.seq,
          key,
          level: event.level,
          tool: event.tool,
          profile: event.profile,
          subject,
          ...text,
          deliveries: [...new Set(rule.body.to)].map((route) =>
            quiet
              ? { route, status: "held", nextAt: quiet }
              : route === "desktop"
                ? { route, status: "sent", sentAt: now }
                : { route, status: "pending", nextAt: now },
          ),
        }),
      )
    }
  }
  return made
}

export interface Senders {
  /** This computer's own notice; false when no notification service runs. */
  os: (title: string, body: string) => Promise<boolean>
  /**
   * The run is WireCat Desktop's, and Desktop shows its own notice for a notification that has a `desktop` route:
   * this computer's notice of such a one is suppressed here, so it comes once.
   */
  desktopShowsOs?: boolean
  /**
   * A route that leaves the computer, by the owner's own CLI. Absent in an agent's call or a read-only run, which
   * never send: their deliveries stay pending for the owner's next command.
   */
  outbound?: (route: string, title: string, body: string) => Promise<{ ok: boolean; error?: string }>
}

export interface SendReport {
  /** Deliveries shown or sent; a `desktop` one only marked sent is not counted. */
  sent: number
  failed: number
  waiting: number
}

type Due = { delivery: StoredDelivery; notification: StoredNotification }

/**
 * Sends what is due, at most `max` messages. Several due on one route go as one message, and so does what waited
 * for quiet hours or the hourly limit. A failed try is tried again after 1 minute, 10 minutes, 1 hour and 6 hours;
 * then it is failed, and a notification that reached no route writes one `notification.failed` event.
 */
export const sendDue = async (
  store: Store,
  senders: Senders,
  { now, language, max = 20, deadline }: { now: number; language: string; max?: number; deadline?: () => boolean },
): Promise<SendReport> => {
  const report: SendReport = { sent: 0, failed: 0, waiting: 0 }
  // Without an outbound sender only what stays on this computer is read; the rest stay due for the owner's command.
  const due = store.notifications.due(now, 200, senders.outbound ? undefined : LOCAL_ROUTES)
  const byRoute = new Map<string, Due[]>()
  for (const one of due) byRoute.set(one.delivery.route, [...(byRoute.get(one.delivery.route) ?? []), one])
  // Desktop reads its route from the store, so a held one whose quiet hours ended is only marked sent.
  const settled = (group: Due[], status: "sent" | "suppressed") => {
    for (const id of store.notifications.claim(
      group.map(({ delivery }) => delivery.id),
      now,
    )) {
      store.notifications.settle(id, status === "sent" ? { status, sentAt: now } : { status })
    }
  }
  settled(byRoute.get("desktop") ?? [], "sent")
  byRoute.delete("desktop")
  if (senders.desktopShowsOs) {
    const hasDesktop = ({ notification }: Due) => notification.deliveries.some((one) => one.route === "desktop")
    const os = byRoute.get("os") ?? []
    settled(os.filter(hasDesktop), "suppressed")
    byRoute.set(
      "os",
      os.filter((one) => !hasDesktop(one)),
    )
  }
  let messages = 0
  for (const [route, all] of byRoute) {
    if (all.length === 0) continue
    if (messages >= max || deadline?.()) break
    const leaves = !(LOCAL_ROUTES as readonly string[]).includes(route)
    if (leaves && store.notifications.sentOn(route, now - HOUR) >= RATE_PER_HOUR) {
      for (const { delivery } of all)
        store.notifications.settle(delivery.id, { status: "held", nextAt: now + 10 * MINUTE })
      report.waiting += all.length
      continue
    }
    const claimed = new Set(
      store.notifications.claim(
        all.map(({ delivery }) => delivery.id),
        now,
      ),
    )
    const group = all.filter(({ delivery }) => claimed.has(delivery.id))
    if (group.length === 0) continue
    const only = group.length === 1 ? group[0] : undefined
    const text = only
      ? { title: only.notification.title ?? only.notification.key, body: only.notification.body ?? "" }
      : batchNotice(
          group.map(({ notification }) => notification.title ?? notification.key),
          language,
        )
    messages += 1
    const outcome =
      route === "os"
        ? (await senders.os(text.title, text.body).catch(() => false))
          ? { ok: true }
          : { ok: false, error: "os.unavailable" }
        : await (senders.outbound as NonNullable<Senders["outbound"]>)(route, text.title, text.body).catch(
            (error: unknown) => ({ ok: false, error: (error as { code?: string }).code ?? "delivery.failed" }),
          )
    for (const { delivery, notification } of group) {
      if (outcome.ok) {
        store.notifications.settle(delivery.id, {
          status: "sent",
          sentAt: now,
          attempts: delivery.attempts + 1,
          errorCode: null,
        })
        report.sent += 1
        continue
      }
      const attempts = delivery.attempts + 1
      // This computer's notice is lost when no notification service runs; trying again later finds none either.
      const wait = route === "os" ? undefined : RETRY_AFTER_MS[attempts - 1]
      if (wait !== undefined) {
        store.notifications.settle(delivery.id, {
          status: "pending",
          attempts,
          nextAt: now + wait,
          errorCode: outcome.error ?? null,
        })
        report.waiting += 1
        continue
      }
      store.notifications.settle(delivery.id, { status: "failed", attempts, errorCode: outcome.error ?? null })
      report.failed += 1
      await reachedNone(store, notification, route, attempts, outcome.error)
    }
  }
  return report
}

/** One `notification.failed` when no route of `notification` got it; never for such a notice itself. */
const reachedNone = async (
  store: Store,
  notification: StoredNotification,
  route: string,
  attempts: number,
  error: string | undefined,
) => {
  if (notification.key === "event/notification.failed") return
  const now = store.notifications.get(notification.id)
  // `desktop` is marked sent whether WireCat Desktop runs or not, so it proves nothing reached the owner. A suppressed
  // `os` does: only a run of Desktop suppresses it, and Desktop shows that notice itself.
  const reached = (one: StoredDelivery) =>
    one.route !== "desktop" && ["sent", "pending", "held", "suppressed"].includes(one.status)
  if (!now || now.deliveries.some(reached)) return
  await store.systemEvents
    .emit({
      type: "notification.failed",
      tool: notification.tool,
      profile: notification.profile,
      subject: `notification:${notification.id}`,
      data: {
        notification: notification.id,
        route: route.split(":")[0],
        attempts,
        ...(error ? { code: error.split(" ")[0]?.toLowerCase() } : {}),
      },
    })
    .catch(() => {})
}
