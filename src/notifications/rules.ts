import { parseRoute, ROUTE_HELP } from "../background/deliver.js"
import { parseDuration } from "../domain/duration.js"
import type { SystemEvent, SystemEventFilter } from "../store/store.js"

/** Which events a rule takes: the parsed form of its `match` query, one list of allowed values per field. */
export type EventMatch = Pick<SystemEventFilter, "types" | "categories" | "levels" | "tools">

/** A rule as it is saved, in the JSON the owner writes with `--file`. */
export interface RuleBody {
  /** A `system-events list` query: `type:auth.expired`, `"level:(warning OR error)" tool:tg`. */
  match: string
  /** `match` parsed when the rule was saved, so sending never parses a query. */
  filter: EventMatch
  /** Routes: `os`, `desktop`, `telegram-bot:<profile>/<chat>`, `email:<profile>/<address>`. */
  to: string[]
  /** Local time, `22:00-08:00`: what comes then waits and goes as one message when they end. */
  quiet_hours?: string
  /** Goes out in quiet hours too. */
  bypass_quiet?: boolean
  /** A repeat of the same event type and subject within this is not told again; 1h if not given. */
  dedupe?: string
}

export interface NotificationRule {
  name: string
  enabled: boolean
  /** Shipped in code; a saved rule of the same name replaces it. */
  shipped: boolean
  /** A shipped rule the owner changed: a row of its name is saved. */
  changed: boolean
  body: RuleBody
}

/** What stays on this computer: shown here, or kept for WireCat Desktop. */
export const LOCAL_ROUTES = ["os", "desktop"] as const

export const DEFAULT_DEDUPE = "1h"

const shipped = (name: string, type: string, dedupe: string): NotificationRule => ({
  name,
  enabled: true,
  shipped: true,
  changed: false,
  body: { match: `type:${type}`, filter: { types: [type] }, to: ["os", "desktop"], dedupe },
})

/**
 * The shipped rules: only `os` and `desktop`, which need no profile. `schedule.failed` is not one: a schedule tells
 * the owner through its own `--notify-on` and `--deliver-to`, and a second notice of the same failure would be noise.
 */
export const SHIPPED_RULES: readonly NotificationRule[] = [
  shipped("sign-in", "auth.expired", "6h"),
  shipped("sync-failed", "sync.failed", "1h"),
  shipped("notification-failed", "notification.failed", "1h"),
]

/** The rules in force: the shipped ones, each replaced by a saved rule of its name, then the owner's own. */
export const rulesInForce = (
  saved: readonly { name: string; body: Record<string, unknown>; enabled: boolean }[],
): NotificationRule[] => {
  const byName = new Map(saved.map((rule) => [rule.name, rule]))
  const own = (rule: { name: string; body: Record<string, unknown>; enabled: boolean }, isShipped: boolean) => ({
    name: rule.name,
    enabled: rule.enabled,
    shipped: isShipped,
    changed: isShipped,
    body: rule.body as unknown as RuleBody,
  })
  return [
    ...SHIPPED_RULES.map((rule) => {
      const replaced = byName.get(rule.name)
      return replaced ? own(replaced, true) : rule
    }),
    ...saved.filter((rule) => !SHIPPED_RULES.some((one) => one.name === rule.name)).map((rule) => own(rule, false)),
  ]
}

const QUIET = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/

/** One problem with a rule: where it is, what is wrong, and how to put it right. */
export interface RuleProblem {
  field: string
  problem: string
  fix: string
}

/** Every problem with `body`'s routes, quiet hours and dedupe; the match was parsed before it got here. */
export const ruleProblems = (body: Omit<RuleBody, "filter">): RuleProblem[] => {
  const problems: RuleProblem[] = []
  if (!Array.isArray(body.to) || body.to.length === 0)
    problems.push({ field: "to", problem: "no route", fix: `name at least one: "os", "desktop", or ${ROUTE_HELP}` })
  for (const route of Array.isArray(body.to) ? body.to : []) {
    if ((LOCAL_ROUTES as readonly string[]).includes(route)) continue
    try {
      parseRoute(route)
    } catch (error) {
      problems.push({
        field: "to",
        problem: `"${route}" is not a route: ${(error as Error).message.replace(/^--deliver-to [^:]+: /, "")}`,
        fix: `write "os", "desktop", or ${ROUTE_HELP}`,
      })
    }
  }
  if (body.quiet_hours !== undefined && !QUIET.test(String(body.quiet_hours)))
    problems.push({
      field: "quiet_hours",
      problem: `"${body.quiet_hours}" is not a window of local time`,
      fix: 'write it as "22:00-08:00", start and end in 24-hour time',
    })
  if (body.dedupe !== undefined)
    try {
      parseDuration(String(body.dedupe), "dedupe")
    } catch {
      problems.push({
        field: "dedupe",
        problem: `"${body.dedupe}" is not a duration`,
        fix: 'write a number and a unit: "30m", "1h", "6h", "1d"',
      })
    }
  if (body.bypass_quiet !== undefined && typeof body.bypass_quiet !== "boolean")
    problems.push({ field: "bypass_quiet", problem: "not true or false", fix: "write true or false, no quotes" })
  return problems
}

export const matches = (filter: EventMatch, event: Pick<SystemEvent, "type" | "category" | "level" | "tool">) =>
  (!filter.types?.length ||
    filter.types.some((type) =>
      type.endsWith(".*") ? event.type.startsWith(type.slice(0, -1)) : event.type === type,
    )) &&
  (!filter.categories?.length || filter.categories.includes(event.category)) &&
  (!filter.levels?.length || filter.levels.includes(event.level)) &&
  (!filter.tools?.length || filter.tools.includes(event.tool))

const minutes = (hhmm: string) => {
  const [hours = 0, mins = 0] = hhmm.split(":").map(Number)
  return hours * 60 + mins
}

/** When the quiet hours `window` that `now` falls in end, in local time; undefined outside them. */
export const quietUntil = (window: string | undefined, now: number): number | undefined => {
  if (!window || !QUIET.test(window)) return undefined
  const [from = "", to = ""] = window.split("-")
  const start = minutes(from)
  const end = minutes(to)
  const at = new Date(now)
  const current = at.getHours() * 60 + at.getMinutes()
  const inside = start <= end ? current >= start && current < end : current >= start || current < end
  if (!inside) return undefined
  const ends = new Date(now)
  ends.setHours(Math.floor(end / 60), end % 60, 0, 0)
  if (ends.getTime() <= now) ends.setDate(ends.getDate() + 1)
  return ends.getTime()
}

export const dedupeMs = (body: RuleBody): number => parseDuration(body.dedupe ?? DEFAULT_DEDUPE, "dedupe")
