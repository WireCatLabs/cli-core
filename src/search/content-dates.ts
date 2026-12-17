import type { DateRange } from "@wirecat/cli-base/query"
import { dayIn } from "../domain/moment.js"

/**
 * Dates a document's own lines carry. A Sheet of payments is edited after the period its rows record, so its last edit
 * alone dropped it from a `date:` window its rows fall in (the Drive pilot, 2026-12-17). A line dates itself when it
 * holds a day; a line under a dated heading takes the heading's day. Only unambiguous forms count: `2026-07-15` and
 * `15.07.2026`. `07/08/2026` reads as July or August depending on who wrote it, so slashes date nothing.
 */

/** Inclusive local days, `YYYY-MM-DD`. */
export interface DayWindow {
  from: string
  to: string
}

/**
 * The longest window that reads a document's lines: a quarter or a year, as a question names them. An open or longer
 * window (`date<2026-01-01`) would hold nearly every dated line ever written, so it reads the document's own date only.
 */
export const MAX_WINDOW_DAYS = 400

const DAY = 86_400_000
const ISO = /(?<![\p{N}-])(\d{4})-(\d{2})-(\d{2})(?![\p{N}])/gu
const DOTTED = /(?<![\p{N}.])(\d{1,2})\.(\d{1,2})\.(\d{4})(?![\p{N}])/gu
const HEADING = /^\s*#{1,6}\s/u

const dayOf = (year: number, month: number, day: number): string | undefined => {
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1) return undefined
  // Day 31 of a 30-day month is no date.
  if (day > new Date(Date.UTC(year, month, 0)).getUTCDate()) return undefined
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`
}

/** The days a line names, as `YYYY-MM-DD`. */
export const lineDays = (line: string): string[] => {
  const days: string[] = []
  for (const [, year, month, day] of line.matchAll(ISO)) {
    const one = dayOf(Number(year), Number(month), Number(day))
    if (one) days.push(one)
  }
  for (const [, day, month, year] of line.matchAll(DOTTED)) {
    const one = dayOf(Number(year), Number(month), Number(day))
    if (one) days.push(one)
  }
  return days
}

/** Each line's days: its own, else those of the heading above it; a heading with no day ends its section's. */
export const datedLines = (lines: readonly string[]): string[][] => {
  let section: string[] = []
  return lines.map((line) => {
    const own = lineDays(line)
    if (HEADING.test(line)) {
      section = own
      return own
    }
    return own.length ? own : section
  })
}

const inside = (days: readonly string[], window: DayWindow) =>
  days.some((day) => day >= window.from && day <= window.to)

/** The indexes of the lines dated inside the window, in order. */
export const linesInside = (lines: readonly string[], window: DayWindow): number[] =>
  datedLines(lines).flatMap((days, index) => (inside(days, window) ? [index] : []))

/**
 * Whether any line of the text is dated inside the window. A line under a dated heading takes the heading's day, so
 * the text holds one exactly when a day of its own is inside: one pass over the whole text, stopping at the first.
 */
export const holdsDayInside = (text: string, window: DayWindow): boolean => {
  for (const [, year, month, day] of text.matchAll(ISO)) {
    const one = dayOf(Number(year), Number(month), Number(day))
    if (one && one >= window.from && one <= window.to) return true
  }
  for (const [, day, month, year] of text.matchAll(DOTTED)) {
    const one = dayOf(Number(year), Number(month), Number(day))
    if (one && one >= window.from && one <= window.to) return true
  }
  return false
}

const spanDays = (window: DayWindow) => (Date.parse(window.to) - Date.parse(window.from)) / DAY + 1

/** The window of a `date:` range in `zone`; none when a side is open or it spans more than `MAX_WINDOW_DAYS`. */
export const dayWindowOf = (range: DateRange, zone: string): DayWindow | undefined => {
  if (range.lower === undefined || range.upper === undefined) return undefined
  const from = dayIn(range.lower_inclusive ? range.lower : range.lower + 1, zone)
  const to = dayIn(range.upper_inclusive ? range.upper : range.upper - 1, zone)
  return windowOf(from, to)
}

/** The window of a period `[from, to)` in epoch ms, read in `zone`. */
export const periodWindowOf = (period: { from: number; to: number }, zone: string): DayWindow | undefined =>
  windowOf(dayIn(period.from, zone), dayIn(period.to - 1, zone))

const windowOf = (from: string, to: string): DayWindow | undefined => {
  const window = { from, to }
  return from <= to && spanDays(window) <= MAX_WINDOW_DAYS ? window : undefined
}

/**
 * What a line dated inside the window holds as text, for an SQL `instr` to pick the candidates: `2026-` and `.2026`
 * for each year of it. Every day the patterns read holds one. By month the pick was 1.5–1.8 s for a 13-month window
 * on the owner's 1,534 documents (35 `instr` each walking every body), by year 0.16–0.32 s, about what reading every
 * body costs (0.2–0.27 s); the line check after it took 10–30 ms.
 */
export const yearMarks = (window: DayWindow): string[] => {
  const marks: string[] = []
  for (let year = Number(window.from.slice(0, 4)); year <= Number(window.to.slice(0, 4)); year++)
    marks.push(`${year}-`, `.${year}`)
  return marks
}
