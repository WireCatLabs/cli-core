import { dateRange, type QueryNode } from "@wirecat/cli-base/query"
import { type DayWindow, dayWindowOf, periodWindowOf } from "../search/content-dates.js"

/** A `date:` leaf's range of times, read in `zone`. */
export const rangeOfDate = (node: Extract<QueryNode, { kind: "predicate" }>, zone: string) =>
  dateRange(
    node.value,
    node.operator === "range" ? (node.upper ?? "*") : node.value,
    node.operator === "range" ? node.lower_inclusive === true : true,
    node.operator === "range" ? node.upper_inclusive === true : true,
    zone,
    node.span,
  )

/** A `date:` leaf's times, and its local days when the range is bounded and short enough to read lines by. */
export const dateResolution = (node: Extract<QueryNode, { kind: "predicate" }>, zone: string) => {
  const date = rangeOfDate(node, zone)
  const days = dayWindowOf(date, zone)
  return { date, ...(days ? { days } : {}) }
}

/**
 * The days a hit's excerpt shows the dated lines of: those of the query's own bounded `date:` (every one it requires,
 * intersected), else the period the question's words name (`named`: those words, or none when not known). None under OR
 * or NOT, where no one window holds.
 */
export const excerptWindow = (
  root: QueryNode | undefined,
  zone: string,
  period: { from: number; to: number; named?: string[] } | undefined,
): (DayWindow & { named?: string[] }) | undefined => {
  const windows: DayWindow[] = []
  let loose = false
  const visit = (node: QueryNode, must: boolean) => {
    if (node.kind === "boolean") {
      for (const { occur, node: inner } of node.clauses) visit(inner, must && occur === "must")
      return
    }
    if (node.field !== "date") return
    const window = must ? dayWindowOf(rangeOfDate(node, zone), zone) : undefined
    if (window) windows.push(window)
    else loose = true
  }
  if (root) visit(root, true)
  if (loose) return undefined
  if (!windows.length) {
    const named = period ? periodWindowOf(period, zone) : undefined
    // A period read from words keeps the gate on asked words even when a caller does not pass those words.
    return named && { ...named, named: period?.named ?? [] }
  }
  const from = windows.map((one) => one.from).reduce((a, b) => (a > b ? a : b))
  const to = windows.map((one) => one.to).reduce((a, b) => (a < b ? a : b))
  return from <= to ? { from, to } : undefined
}
