import { CliError } from "@wirecat/cli-base"
import { describe, expect, it } from "vitest"
import type { EntryInput } from "../meetings/index.js"
import { type AfterWriteProbe, afterWriteContract, allowedProfile } from "../testing/after-write-contract.js"
import { fakeCalendarWriter, memoryEventStore } from "./testing/index.js"
import type { CalendarWrite } from "./writer.js"
import {
  createEvent,
  createEventFromText,
  deleteEvent,
  importEvents,
  moveEvent,
  respondToEvent,
  updateEvent,
  type WriteContext,
} from "./writes.js"

const HOUR = 3_600_000
const NOW = Date.UTC(2026, 9, 27, 9)
const ask = async () => {}

const single: EntryInput = {
  externalId: "e1",
  icalUid: "e1@example.com",
  kind: "single",
  status: "confirmed",
  title: "Example review",
  startsAt: NOW + 2 * HOUR,
  endsAt: NOW + 3 * HOUR,
  participants: [{ email: "owner@example.com", self: true, organizer: true, response: "accepted" }],
}
const series: EntryInput = {
  externalId: "s1",
  kind: "series",
  status: "confirmed",
  title: "Example standup",
  startsAt: NOW + HOUR,
  endsAt: NOW + 2 * HOUR,
  recurrence: ["RRULE:FREQ=DAILY"],
}
const slot: EntryInput = {
  ...series,
  externalId: "s1_2",
  kind: "occurrence",
  recurrence: null,
  seriesExternalId: "s1",
  originalStartsAt: NOW + 25 * HOUR,
  startsAt: NOW + 25 * HOUR,
  endsAt: NOW + 26 * HOUR,
}
const ICS = ["a", "b"].flatMap((uid) => [
  "BEGIN:VEVENT",
  `UID:${uid}@example.com`,
  "DTSTART:20261103T200000Z",
  "END:VEVENT",
])
const CALENDAR = ["BEGIN:VCALENDAR", ...ICS, "END:VCALENDAR"].join("\n")

const calendarOver = async (probe: Pick<AfterWriteProbe, "writer" | "asked">) => {
  const profile = allowedProfile(
    ...["create", "update", "delete", "delete.series", "respond", "move", "import", "notify"].map((k) => `events.${k}`),
  )
  const store = memoryEventStore()
  const base = { timezone: "UTC", syncByDefault: true }
  const [work, family] = await store.saveCalendars(
    1,
    [
      { ...base, externalId: "primary", title: "Work", accessRole: "owner", primary: true },
      { ...base, externalId: "family", title: "Family", accessRole: "writer", primary: false },
    ],
    NOW,
  )
  const [from, to] = [work?.id as number, family?.id as number]
  const writer = fakeCalendarWriter({ now: () => NOW })
  await store.saveEntries(from, writer.put("primary", single, series, slot), NOW)
  const refOf = async (id: string) => `event:${(await store.entry(from, id))?.eventId}`
  const names = { notify: "n", id: "id", calendar: "c", series: "s", following: "f", repeat: "r", conference: "x" }
  const context: WriteContext = {
    store: probe.asked(store),
    accountId: 1,
    writes: { writer: probe.writer(writer), ...profile },
    ask,
    now: NOW,
    zone: "UTC",
    names,
  }
  return { ...profile, store, writer, context, from, to, one: await refOf("e1"), later: await refOf("s1_2") }
}
type Calendar = Awaited<ReturnType<typeof calendarOver>>

const TIMES = { startTime: "2026-11-02T10:00", endTime: "2026-11-02T11:00" }
const CALENDAR_WRITES: Record<CalendarWrite | "update-following" | "delete-following", (c: Calendar) => unknown> = {
  create: ({ context }) => createEvent(context, "primary", { title: "Example", ...TIMES }),
  "quick-add": ({ context }) => createEventFromText(context, "primary", "Lunch tomorrow at 12"),
  import: ({ context }) => importEvents(context, "primary", CALENDAR),
  update: ({ context, one }) => updateEvent(context, one, { title: "New" }),
  delete: ({ context, one }) => deleteEvent(context, one),
  respond: ({ context, one }) => respondToEvent(context, one, "declined"),
  move: ({ context, one }) => moveEvent(context, one, "family"),
  "update-following": ({ context, later }) => updateEvent(context, later, { title: "New" }, { following: true }),
  "delete-following": ({ context, later }) => deleteEvent(context, later, { following: true }),
}

describe("calendar writes", () => {
  for (const [write, act] of Object.entries(CALENDAR_WRITES)) {
    const { name, run } = afterWriteContract(write, async (probe) => {
      const calendar = await calendarOver(probe)
      return { act: async () => act(calendar), journal: calendar.journal }
    })
    it(name, run)
  }

  const through: Pick<AfterWriteProbe, "writer" | "asked"> = { writer: (one) => one, asked: (one) => one }

  it("a move the store cannot save leaves the event on its old calendar, not on neither", async () => {
    const { context, writer, store, from, to, one } = await calendarOver(through)
    const move = writer.move as NonNullable<typeof writer.move>
    writer.move = async (...args) => ({ ...(await move(...args)), startsAt: NOW + HOUR, endsAt: NOW })
    await expect(moveEvent(context, one, "family")).rejects.toMatchObject({ details: { sent: true, retryable: false } })
    expect(await store.entry(from, "e1")).toMatchObject({ status: "confirmed" })
    expect(await store.entry(to, "e1")).toBeNull()
  })

  it("an import that stops part way is journaled as sent, with what was imported and what stopped it", async () => {
    const { context, writer, journal } = await calendarOver(through)
    const add = writer.importEvent as NonNullable<typeof writer.importEvent>
    let calls = 0
    writer.importEvent = async (...args) => {
      calls += 1
      if (calls === 2) throw new CliError("network_error", "the provider did not answer", { retryable: true })
      return add(...args)
    }
    await expect(importEvents(context, "primary", CALENDAR)).rejects.toMatchObject({
      code: "network_error",
      details: { sent: true, retryable: false, imported: ["a@example.com"], failed: "b@example.com" },
    })
    expect(journal()).toMatchObject([{ outcome: "sent", errorCode: "network_error", key: "events.import" }])
  })

  it("an import refused at its first event made nothing, and is journaled as failed", async () => {
    const { context, writer, journal } = await calendarOver(through)
    writer.importEvent = async () => {
      throw new CliError("permission_error", "the provider refused")
    }
    const failed = await importEvents(context, "primary", CALENDAR).catch((error) => error)
    expect(failed.details).toMatchObject({ imported: [], failed: "a@example.com" })
    expect(failed.details.sent).toBeUndefined()
    expect(journal()).toMatchObject([{ outcome: "failed", errorCode: "permission_error" }])
  })

  it("an event imported but not saved is named as imported and unsaved, never as failed", async () => {
    const { context, store } = await calendarOver(through)
    store.saveEntries = async () => {
      throw new Error("database is locked")
    }
    const failed = await importEvents(context, "primary", CALENDAR).catch((error) => error)
    expect(failed.details).toMatchObject({ sent: true, imported: ["a@example.com"], unsaved: "a@example.com" })
    expect(failed.details.failed).toBeUndefined()
  })
})
