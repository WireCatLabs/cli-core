import { zonedMoment } from "@wirecat/cli-base/query"

/** @experimental */
export type DateOrder = "dmy" | "mdy"

const offsetAt = (instant: number, zone: string) => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(instant)
  const part = (type: string) => Number(parts.find((one) => one.type === type)?.value ?? 0)
  return Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"), part("second")) - instant
}

/** The instant of a wall time in `zone`; one a clock change skips or repeats is read at the zone's first offset. */
export const instantOf = (wall: string, zone: string): { at: number; shifted: boolean } => {
  try {
    return { at: zonedMoment(wall, zone, { start: 0, end: wall.length }), shifted: false }
  } catch {
    const utc = Date.parse(`${wall}Z`)
    return { at: utc - offsetAt(utc - offsetAt(utc, zone), zone), shifted: true }
  }
}

const pad = (value: number) => String(value).padStart(2, "0")

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]

const NUMERIC = /^(\d{1,4})[./-](\d{1,2})[./-](\d{1,4})$/
const NAMED = /^(\d{1,2})[\s-]([A-Za-z]{3})[A-Za-z]*\.?[\s-](\d{2}|\d{4})$/

/** A date cell as its numbers: `[a, b, c]` as written, or a year-first or month-named date already placed. */
type DateParts = { numbers: [string, string, string] } | { day: string }

const partsOf = (text: string): DateParts | undefined => {
  const value = text.trim()
  const numeric = NUMERIC.exec(value)
  if (numeric) return { numbers: [numeric[1] ?? "", numeric[2] ?? "", numeric[3] ?? ""] }
  const named = NAMED.exec(value)
  const month = MONTHS.indexOf(named?.[2]?.toLowerCase() ?? "")
  if (!named || month < 0) return undefined
  const year = (named[3] ?? "").length === 2 ? 2000 + Number(named[3]) : Number(named[3])
  return { day: `${year}-${pad(month + 1)}-${pad(Number(named[1]))}` }
}

/**
 * Which of day and month comes first in these date cells: told only by a number above 12; `both` when the cells
 * disagree. A year written first is always followed by the month.
 */
export const orderOfDates = (cells: readonly string[]): DateOrder | "both" | undefined => {
  let dmy = false
  let mdy = false
  for (const cell of cells) {
    const parts = partsOf(cell)
    if (!parts || !("numbers" in parts) || parts.numbers[0].length === 4) continue
    if (Number(parts.numbers[0]) > 12) dmy = true
    if (Number(parts.numbers[1]) > 12) mdy = true
  }
  return dmy && mdy ? "both" : dmy ? "dmy" : mdy ? "mdy" : undefined
}

/** Whether every cell names its day without an order: year first or a month by name. */
export const needsNoOrder = (cells: readonly string[]) =>
  cells.every((cell) => {
    const parts = partsOf(cell)
    return parts !== undefined && (!("numbers" in parts) || parts.numbers[0].length === 4)
  })

/** A date cell as `YYYY-MM-DD`, read in `order` when day and month are both numbers; `undefined` when it is none. */
export const dayOf = (cell: string, order: DateOrder | undefined): string | undefined => {
  const parts = partsOf(cell)
  if (!parts) return undefined
  let day: string
  if ("day" in parts) day = parts.day
  else {
    const [a, b, c] = parts.numbers
    if (a.length === 4) day = `${a}-${pad(Number(b))}-${pad(Number(c))}`
    else if (order === undefined || (c.length !== 2 && c.length !== 4)) return undefined
    else {
      const year = c.length === 2 ? 2000 + Number(c) : Number(c)
      const [month, date] = order === "dmy" ? [b, a] : [a, b]
      day = `${year}-${pad(Number(month))}-${pad(Number(date))}`
    }
  }
  const [year, month, date] = day.split("-").map(Number) as [number, number, number]
  const check = new Date(Date.UTC(year, month - 1, date))
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === date
    ? day
    : undefined
}

const CLOCK = /^(\d{1,2})[:.](\d{2})(?:[:.](\d{2}))?(?:\s*([AaPp])\.?\s?[Mm]\.?)?$/

/** A clock cell (`17:05`, `5:05:09 PM`) as `HH:MM:SS`; `undefined` when it is none. */
export const clockOf = (cell: string): string | undefined => {
  const found = CLOCK.exec(cell.trim())
  if (!found) return undefined
  let hour = Number(found[1])
  const minute = Number(found[2])
  const second = Number(found[3] ?? 0)
  const meridiem = found[4]?.toUpperCase()
  if (meridiem !== undefined) {
    if (hour < 1 || hour > 12) return undefined
    hour = (hour % 12) + (meridiem === "P" ? 12 : 0)
  }
  if (hour > 23 || minute > 59 || second > 59) return undefined
  return `${pad(hour)}:${pad(minute)}:${pad(second)}`
}
