import { describe, expect, it } from "vitest"
import { datedLines, dayWindowOf, holdsDayInside, lineDays, MAX_WINDOW_DAYS, yearMarks } from "./content-dates.js"

const UTC = "UTC"
const ms = (iso: string) => Date.parse(iso)

describe("lineDays", () => {
  it.each([
    ["Row 3: Date: 2026-07-15 · Amount: 100", ["2026-07-15"]],
    ["paid 15.08.2026 and 1.9.2026", ["2026-08-15", "2026-09-01"]],
    ["at 2026-07-15T10:00:00Z", ["2026-07-15"]],
    // A slash date reads as either month, so it dates nothing.
    ["07/08/2026", []],
    // No such day.
    ["2026-02-30 and 31.06.2026 and 2026-13-01", []],
    ["invoice 12026-07-15 and 2026-07-155", []],
    ["version 1.2.3", []],
  ])("%s", (line, days) => {
    expect(lineDays(line)).toEqual(days)
  })
})

describe("datedLines", () => {
  it("dates a line under a dated heading by that heading, until a heading without one", () => {
    expect(datedLines(["## 2026-07-15 call", "we agreed", "# Tab 2", "Row 1: no date"])).toEqual([
      ["2026-07-15"],
      ["2026-07-15"],
      [],
      [],
    ])
  })
})

describe("dayWindowOf", () => {
  it("reads a closed range as its local days", () => {
    const range = {
      lower: ms("2026-07-01T00:00:00+03:00"),
      upper: ms("2026-09-30T23:59:59.999+03:00"),
      lower_inclusive: true,
      upper_inclusive: true,
    }
    expect(dayWindowOf(range, "Europe/Moscow")).toEqual({ from: "2026-07-01", to: "2026-09-30" })
  })

  it("leaves out the day an exclusive upper bound starts", () => {
    const range = { lower: ms("2026-07-01"), upper: ms("2026-10-01"), lower_inclusive: true, upper_inclusive: false }
    expect(dayWindowOf(range, UTC)).toEqual({ from: "2026-07-01", to: "2026-09-30" })
  })

  it("reads no window from an open or a long range", () => {
    expect(dayWindowOf({ lower: ms("2026-07-01"), lower_inclusive: true, upper_inclusive: true }, UTC)).toBeUndefined()
    const long = ms("2026-01-01") + (MAX_WINDOW_DAYS + 1) * 86_400_000
    expect(
      dayWindowOf({ lower: ms("2026-01-01"), upper: long, lower_inclusive: true, upper_inclusive: false }, UTC),
    ).toBeUndefined()
  })
})

describe("holdsDayInside", () => {
  const window = { from: "2026-07-01", to: "2026-09-30" }
  it.each([
    ["Row 1: 2026-09-30", true],
    ["Row 1: 01.07.2026", true],
    ["Row 1: 2026-10-01", false],
    ["Row 1: 30.06.2026", false],
    ["Row 1: 08/15/2026", false],
  ])("%s", (text, inside) => {
    expect(holdsDayInside(`# Tab 1\n${text}`, window)).toBe(inside)
  })
})

describe("yearMarks", () => {
  it("names every year of the window in each form a dated line holds", () => {
    const marks = yearMarks({ from: "2026-11-20", to: "2027-01-05" })
    expect(marks).toEqual(["2026-", ".2026", "2027-", ".2027"])
    // Every form lineDays reads holds one of the marks.
    for (const line of ["2026-12-31", "5.1.2027", "05.01.2027", "20.11.2026"])
      expect(marks.some((mark) => line.includes(mark))).toBe(true)
  })
})
