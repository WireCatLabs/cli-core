import { strToU8, zipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { detectExport } from "../domain/imports/detect.js"
import { exportFixture } from "../testing/export-fixtures.js"
import { envelopeOfIcs } from "./ics-envelope.js"

const fixture = exportFixture

const OPTIONS = { provider: "import", account: "calendar", batchId: "b-1" }

const byId = (records: { external_id: string; fields?: Record<string, unknown> | null }[]) =>
  Object.fromEntries(records.map(({ external_id, fields }) => [external_id, fields]))

describe("envelopeOfIcs", () => {
  it("reads Google's export: zones, all-day, a repeating event and its moved occurrence, people by e-mail", () => {
    const { envelope, issues } = envelopeOfIcs(
      [{ name: "harbour-work.ics", text: fixture("harbour-work.ics") }],
      OPTIONS,
    )
    const events = byId(envelope.records.filter(({ type }) => type === "event"))
    const standups = Object.keys(events).filter((id) => id.startsWith("standup-weekly@acme-test.org/"))
    expect(Object.keys(events)).toEqual([
      "quay-review-01@acme-test.org",
      "regatta-weekend@acme-test.org",
      ...standups,
      "dredging-call@acme-test.org",
    ])
    expect(standups).toHaveLength(18)
    expect(events["quay-review-01@acme-test.org"]).toEqual({
      kind: "calendar",
      title: "Quay design review",
      started_at: "2026-11-27T09:00:00.000Z",
      ended_at: "2026-11-27T10:30:00.000Z",
      time_zone: "Europe/Madrid",
      location: "Harbour office, Quay 3",
      description:
        "Walk through the breakwater drawings, then agree the survey dates.\n" +
        "Bring the tide tables; Ravi has the latest.",
      url: "https://calendar.acme-test.org/event/quay-review-01",
      calendar: "Harbour work",
    })
    expect(events["regatta-weekend@acme-test.org"]).toMatchObject({
      started_at: "2026-12-05T00:00:00Z",
      ended_at: "2026-12-07T00:00:00Z",
      all_day: true,
    })
    expect(events["standup-weekly@acme-test.org/2026-12-02T08:30:00.000Z"]).toEqual({
      kind: "calendar",
      title: "Pontoon crew standup",
      started_at: "2026-12-02T08:30:00.000Z",
      ended_at: "2026-12-02T08:45:00.000Z",
      time_zone: "Europe/Madrid",
      calendar: "Harbour work",
      rrule: "FREQ=WEEKLY;BYDAY=WE;UNTIL=20270331T225959Z",
      recurrence_of: "standup-weekly@acme-test.org",
      original_start: "2026-12-02T08:30:00.000Z",
    })
    expect(events["standup-weekly@acme-test.org/2026-12-09T08:30:00.000Z"]).toMatchObject({
      title: "Pontoon crew standup (moved to Thursday)",
      started_at: "2026-12-10T10:00:00.000Z",
      recurrence_of: "standup-weekly@acme-test.org",
    })
    expect(events["standup-weekly@acme-test.org/2026-12-23T08:30:00.000Z"]).toMatchObject({
      started_at: "2026-12-23T08:30:00.000Z",
      status: "cancelled",
    })
    expect(events["standup-weekly@acme-test.org/2027-01-13T08:30:00.000Z"]).toMatchObject({
      started_at: "2027-01-13T08:30:00.000Z",
      status: "cancelled",
    })
    expect(events["standup-weekly@acme-test.org/2027-03-31T07:30:00.000Z"]).toMatchObject({
      started_at: "2027-03-31T07:30:00.000Z",
    })
    expect(events["standup-weekly@acme-test.org/2027-03-31T07:30:00.000Z"]).not.toHaveProperty("status")
    expect(events["dredging-call@acme-test.org"]).toMatchObject({
      title: "Dredging contractor call",
      started_at: "2026-12-15T15:00:00.000Z",
      status: "cancelled",
    })
    const people = envelope.records.filter(({ type }) => type === "person")
    expect(people.map(({ external_id, fields }) => [external_id, fields])).toEqual([
      ["email:lena.ortiz@acme-test.org", { email: "lena.ortiz@acme-test.org", name: "Lena Ortiz" }],
      ["email:ravi.menon@acme-test.org", { email: "ravi.menon@acme-test.org", name: "Menon, Ravi" }],
      ["email:tomas.reyes@acme-test.org", { email: "tomas.reyes@acme-test.org", name: "Tomas Reyes" }],
    ])
    const review = envelope.records.find(({ external_id }) => external_id === "quay-review-01@acme-test.org")
    expect(review?.relations?.map(({ role, external_id }) => [role, external_id])).toEqual([
      ["organizer", "email:lena.ortiz@acme-test.org"],
      ["attendees", "email:lena.ortiz@acme-test.org"],
      ["attendees", "email:ravi.menon@acme-test.org"],
    ])
    expect(issues).toEqual([
      {
        file: "harbour-work.ics",
        line: 34,
        message: "quay-review-01@acme-test.org: ATTENDEE urn:x-resource:harbour-room-2 has no e-mail address: left out",
      },
    ])
  })

  it("expands a series with no end to a year past the import, and keeps a rule it cannot expand as text", () => {
    const text = [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      "UID:family-dinner@acme-test.org",
      "DTSTART;VALUE=DATE:20260104",
      "DTEND;VALUE=DATE:20260105",
      "RRULE:FREQ=MONTHLY;BYDAY=1SU",
      "RDATE;VALUE=DATE:20260110",
      "SUMMARY:Family dinner",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:hourly@acme-test.org",
      "DTSTART:20260105T090000Z",
      "DTEND:20260105T091000Z",
      "RRULE:FREQ=HOURLY",
      "SUMMARY:Hourly ping",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n")
    const now = Date.parse("2026-06-15T00:00:00Z")
    const { envelope, issues } = envelopeOfIcs([{ name: "family.ics", text }], { ...OPTIONS, now })
    const events = byId(envelope.records.filter(({ type }) => type === "event"))
    const dinners = Object.keys(events).filter((id) => id.startsWith("family-dinner@acme-test.org/"))
    expect(dinners.at(0)).toBe("family-dinner@acme-test.org/2026-01-04T00:00:00.000Z")
    expect(dinners).toContain("family-dinner@acme-test.org/2026-01-10T00:00:00.000Z")
    expect(dinners.at(-1)).toBe("family-dinner@acme-test.org/2027-06-06T00:00:00.000Z")
    expect(events["family-dinner@acme-test.org/2026-02-01T00:00:00.000Z"]).toMatchObject({
      started_at: "2026-02-01T00:00:00Z",
      ended_at: "2026-02-02T00:00:00Z",
      all_day: true,
    })
    expect(events["hourly@acme-test.org"]).toMatchObject({ rrule: "FREQ=HOURLY" })
    expect(issues).toEqual([
      {
        file: "family.ics",
        line: 10,
        message: "hourly@acme-test.org: RRULE FREQ=HOURLY is not expanded: kept as one event with its rule as text",
      },
    ])
  })

  it("resolves a zone from its VTIMEZONE, a Windows name and a fixed offset; a floating time is UTC, reported", () => {
    const { envelope, issues } = envelopeOfIcs(fixture("planner-export.ics"), OPTIONS)
    const events = byId(envelope.records)
    expect(events["lisbon-visit@acme-test.org"]).toMatchObject({
      started_at: "2026-12-03T14:00:00.000Z",
      ended_at: "2026-12-03T16:00:00.000Z",
      time_zone: "Europe/Lisbon",
    })
    expect(events["gulf-call@acme-test.org"]).toMatchObject({ started_at: "2026-12-04T05:00:00.000Z" })
    expect(events["berlin-sync@acme-test.org"]).toMatchObject({
      title: "(no title)",
      started_at: "2026-12-08T14:00:00.000Z",
    })
    expect(events["floating-lunch@acme-test.org"]).toMatchObject({
      started_at: "2026-12-09T13:00:00.000Z",
      floating: true,
    })
    expect(issues.map(({ line, message }) => [line, message])).toEqual([
      [42, expect.stringContaining("has a time with no zone and the calendar names none (X-WR-TIMEZONE): read as UTC")],
      [48, expect.stringContaining("Mars/Olympus, which is not an IANA zone")],
    ])
  })

  it("reads a Takeout zip of calendars, keeps an event two calendars share once, reports what it did not read", () => {
    const zip = zipSync({
      "Takeout/Calendar/Harbour work.ics": strToU8(fixture("harbour-work.ics")),
      "Takeout/Calendar/Shared.ics": strToU8(
        fixture("harbour-work.ics").replace("X-WR-CALNAME:Harbour work", "X-WR-CALNAME:Shared"),
      ),
      "Takeout/archive_browser.html": strToU8("<html></html>"),
    })
    const files = [{ name: "takeout.zip", bytes: zip }]
    expect(detectExport(files)).toBe("ics")
    const { envelope, issues } = envelopeOfIcs(files, OPTIONS)
    const shared = { name: "Shared.ics", text: fixture("harbour-work.ics").replace("Harbour work", "Shared") }
    const work = { name: "Harbour work.ics", text: fixture("harbour-work.ics") }
    expect(envelopeOfIcs([shared, work], OPTIONS).envelope).toEqual(envelopeOfIcs([work, shared], OPTIONS).envelope)
    expect(envelope.records.filter(({ type }) => type === "event")).toHaveLength(21)
    expect(issues.map(({ file, message }) => [file, message])).toContainEqual([
      "takeout.zip/Takeout/archive_browser.html",
      "not an .ics file: not read",
    ])
    expect(issues.map(({ message }) => message)).toContainEqual(
      "quay-review-01@acme-test.org is in takeout.zip/Takeout/Calendar/Harbour work.ics already: left out",
    )
  })

  it("refuses a file that is not iCalendar as an issue, and reads the others", () => {
    const { envelope, issues } = envelopeOfIcs(
      [
        { name: "notes.ics", text: "hello" },
        { name: "harbour-work.ics", text: fixture("harbour-work.ics") },
      ],
      OPTIONS,
    )
    expect(issues).toContainEqual({ file: "notes.ics", message: expect.stringContaining("not iCalendar") })
    expect(envelope.records.filter(({ type }) => type === "event")).toHaveLength(21)
  })

  it("reports what a broken file holds: another component, an alarm left open, an event the file cuts off", () => {
    const text = [
      "BEGIN:VCALENDAR",
      "BEGIN:VTODO",
      "UID:todo-1@acme-test.org",
      "SUMMARY:Order buoys",
      "END:VTODO",
      "BEGIN:VEVENT",
      "UID:alarm-open@acme-test.org",
      "DTSTART:20261211T090000Z",
      "SUMMARY:Tide check",
      "ATTENDEE;CN=Zora Vint:zora.vint@acme-test.org",
      "BEGIN:VALARM",
      "TRIGGER:-PT10M",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:cut-off@acme-test.org",
      "DTSTART:20261212T090000Z",
    ].join("\r\n")
    const { envelope, issues } = envelopeOfIcs(text, OPTIONS)
    expect(envelope.records.map(({ type, external_id }) => [type, external_id])).toEqual([
      ["person", "email:zora.vint@acme-test.org"],
      ["event", "alarm-open@acme-test.org"],
    ])
    expect(issues.map(({ line, message }) => [line, message])).toEqual([
      [2, "a VTODO, not an event: left out"],
      [14, "the file ends inside this event: left out"],
    ])
  })
})
