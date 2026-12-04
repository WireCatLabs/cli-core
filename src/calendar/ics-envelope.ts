import { isIcs } from "../domain/imports/detect.js"
import {
  boundedId,
  clipped,
  type ExportFile,
  hasExtension,
  type ImportIssue,
  isTimeZone,
  linesOf,
  textsOf,
} from "../domain/imports/files.js"
import type { EnvelopeRecord, RecordRelation, RecordsEnvelope } from "../domain/records.js"
import type { EntryInput } from "../meetings/index.js"
import { expandSeries, unexpandable } from "./expand.js"
import { feedEntry } from "./feeds.js"
import { type IcsEvent, type IcsOverride, readIcs } from "./ics.js"
import { WINDOWS_ZONES } from "./windows-zones.generated.js"

/** @experimental */
export interface IcsEnvelopeOptions {
  provider: string
  account: string
  batchId: string
  /** When the import runs: a series with no end is expanded to a year past it. */
  now?: number
}

interface Line {
  number: number
  text: string
}

/** RFC 5545 \u00a73.1: a line that starts with a space or a tab goes on the one before; each keeps where it started. */
const unfolded = (text: string): Line[] => {
  const lines: Line[] = []
  for (const [index, raw] of linesOf(text).entries()) {
    const last = lines[lines.length - 1]
    if (last && /^[ \t]/.test(raw)) last.text += raw.slice(1)
    else if (raw.trim() !== "") lines.push({ number: index + 1, text: raw })
  }
  return lines
}

const headOf = (text: string) => {
  let quoted = false
  for (let at = 0; at < text.length; at++) {
    if (text[at] === '"') quoted = !quoted
    else if (text[at] === ":" && !quoted) return { head: text.slice(0, at), value: text.slice(at + 1) }
  }
  return { head: text, value: "" }
}

const nameOf = (line: Line) => (headOf(line.text).head.split(";")[0] ?? "").toUpperCase()
const TZID = /;TZID=("?)([^;:"]*)\1/i
const tzidOf = (line: Line) => TZID.exec(headOf(line.text).head)?.[2]

interface Timezone {
  location?: string
  daylight: boolean
  offsets: string[]
}

/**
 * A TZID the reader does not know as it is, as an IANA zone: the VTIMEZONE's `X-LIC-LOCATION`, an IANA name the TZID
 * ends with (`/mozilla.org/20050126_1/Europe/Berlin`), or a fixed offset when the zone has no daylight time.
 */
const ianaOf = (tzid: string, zone: Timezone | undefined): string | undefined => {
  if (isTimeZone(tzid) || Object.hasOwn(WINDOWS_ZONES, tzid)) return undefined
  if (zone?.location && isTimeZone(zone.location)) return zone.location
  const parts = tzid.split("/")
  for (const size of [3, 2]) {
    const tail = parts.slice(-size).join("/")
    if (parts.length >= size && tail.includes("/") && isTimeZone(tail)) return tail
  }
  const offset =
    zone && !zone.daylight && zone.offsets.length === 1 ? /^([+-])(\d{2})00$/.exec(zone.offsets[0] ?? "") : null
  if (!offset) return undefined
  const hours = Number(offset[2])
  // Etc/GMT names flip the sign: Etc/GMT-3 is three hours ahead of UTC.
  return hours === 0 ? "UTC" : `Etc/GMT${offset[1] === "+" ? "-" : "+"}${hours}`
}

interface Block {
  line: number
  /** The event's own properties, not those of a VALARM inside it. */
  own: Line[]
}

interface Calendar {
  name?: string
  floatingZone?: string
  zones: Map<string, Timezone>
  events: Block[]
  /** What gives no record: another component (VTODO, VJOURNAL), an event the file cuts off. */
  unread: { line: number; message: string }[]
}

const calendarOf = (text: string): Calendar => {
  const calendar: Calendar = { zones: new Map(), events: [], unread: [] }
  let event: Block | undefined
  let depth = 0
  let other: string | undefined
  let zone: { tzid?: string; value: Timezone } | undefined
  let part: string | undefined
  for (const line of unfolded(text)) {
    const name = nameOf(line)
    const raw = headOf(line.text).value.trim()
    const value = raw.toUpperCase()
    if (event) {
      // RFC 5545 nests no VEVENT in a VEVENT: its END closes the event even when a VALARM inside was never closed.
      if (name === "END" && value === "VEVENT") {
        calendar.events.push(event)
        event = undefined
        depth = 0
      } else if (name === "BEGIN") depth++
      else if (name === "END" && depth > 0) depth--
      else if (depth === 0) event.own.push(line)
    } else if (other) {
      if (name === "END" && value === other) other = undefined
    } else if (name === "BEGIN" && value === "VEVENT") event = { line: line.number, own: [] }
    else if (name === "BEGIN" && value === "VTIMEZONE") zone = { value: { daylight: false, offsets: [] } }
    else if (zone) {
      if (name === "TZID") zone.tzid = raw
      else if (name === "X-LIC-LOCATION") zone.value.location = raw
      else if (name === "BEGIN") {
        part = value
        if (part === "DAYLIGHT") zone.value.daylight = true
      } else if (name === "TZOFFSETTO" && part === "STANDARD" && !zone.value.offsets.includes(raw))
        zone.value.offsets.push(raw)
      else if (name === "END" && value === "VTIMEZONE") {
        if (zone.tzid) calendar.zones.set(zone.tzid, zone.value)
        zone = undefined
      }
    } else if (name === "BEGIN" && value !== "VCALENDAR") {
      other = value
      calendar.unread.push({ line: line.number, message: `a ${value}, not an event: left out` })
    } else if (name === "X-WR-CALNAME" && calendar.name === undefined)
      calendar.name = raw.replace(/\\([\\;,])/g, "$1").trim() || undefined
    else if (name === "X-WR-TIMEZONE" && isTimeZone(raw)) calendar.floatingZone = raw
  }
  if (event) calendar.unread.push({ line: event.line, message: "the file ends inside this event: left out" })
  return calendar
}

const isFloating = (line: Line) => tzidOf(line) === undefined && /^\d{8}T\d{6}$/.test(headOf(line.text).value.trim())

const withZones = (line: Line, zones: Map<string, Timezone>): string => {
  const tzid = tzidOf(line)
  const iana = tzid === undefined ? undefined : ianaOf(tzid, zones.get(tzid))
  if (iana === undefined) return line.text
  const { head, value } = headOf(line.text)
  return `${head.replace(TZID, `;TZID=${iana}`)}:${value}`
}

const isoOf = (at: number) => new Date(at).toISOString()

const personId = (email: string) => `email:${email}`

/** A series with no end is expanded this far past the import, or past its file's latest event when that is later. */
const HORIZON_MS = 366 * 86_400_000

interface ReadEvent {
  event: IcsEvent | IcsOverride
  file: string
  line: number
  calendarName?: string
  floating: boolean
  relations: RecordRelation[]
  report: (message: string, line?: number) => void
}

const recurrenceIdOf = (event: IcsEvent | IcsOverride) =>
  "recurrenceId" in event ? (event as IcsOverride).recurrenceId : undefined

const startOf = (event: IcsEvent) =>
  event.startDate === undefined ? (event.startsAt ?? 0) : Date.parse(`${event.startDate}T00:00:00Z`)

/** The slot's own times and status over the event's text; `original` names the slot of its series. */
const eventRecord = (
  { event, line, calendarName, floating, relations, report }: ReadEvent,
  slot?: { original: number; entry: EntryInput; rrule?: string },
): EnvelopeRecord => {
  const original = slot?.original ?? recurrenceIdOf(event)
  const externalId = boundedId("ics:", original === undefined ? event.uid : `${event.uid}/${isoOf(original)}`)
  const clip = (value: string, max: number, what: string) => clipped(value, max, what, (why) => report(why, line))
  const rules = slot ? [] : (event.recurrence ?? [])
  const rrule = slot?.rrule ?? rules.find((one) => /^RRULE[:;]/i.test(one))
  const allDay = event.startDate !== undefined
  const entry = slot?.entry
  const startDate = entry ? entry.startDate : event.startDate
  const endDate = entry ? entry.endDate : event.endDate
  const status = entry ? entry.status : event.status
  return {
    key: `event:${externalId}`,
    type: "event",
    external_id: externalId,
    operation: "upsert",
    fields: {
      kind: "calendar",
      title: clip(event.title?.trim() || "(no title)", 500, "the title"),
      ...(allDay
        ? { started_at: `${startDate}T00:00:00Z`, ended_at: `${endDate}T00:00:00Z`, all_day: true }
        : {
            started_at: isoOf((entry ? entry.startsAt : event.startsAt) as number),
            ended_at: isoOf((entry ? entry.endsAt : event.endsAt) as number),
          }),
      ...(event.timezone && event.timezone !== "UTC" && !allDay ? { time_zone: event.timezone } : {}),
      ...(floating ? { floating: true } : {}),
      ...(event.location ? { location: clip(event.location, 2000, "the location") } : {}),
      ...(event.description ? { description: clip(event.description, 20_000, "the description") } : {}),
      ...(event.url ? { url: event.url } : {}),
      ...(calendarName ? { calendar: calendarName } : {}),
      ...(rrule ? { rrule: rrule.slice(rrule.indexOf(":") + 1) } : {}),
      ...(rules.length > (rrule ? 1 : 0) ? { recurrence: rules } : {}),
      ...(original === undefined ? {} : { recurrence_of: event.uid, original_start: isoOf(original) }),
      ...(status === "tentative" || status === "cancelled" ? { status } : {}),
    },
    ...(relations.length ? { relations } : {}),
  }
}

/**
 * iCalendar files (`.ics`, one per calendar as Google Takeout writes them, or the zip that holds them) as a records
 * envelope: one `event` of kind `calendar` per VEVENT, keyed by its UID, and one person per attendee's or organizer's
 * e-mail. A repeating event becomes one event per occurrence, keyed by its UID and the slot's original start, so each
 * is found on its own date: RRULE and RDATE slots, a changed occurrence (RECURRENCE-ID) in place of its slot, up to a
 * year past the import for a series with no end. A cancelled event, a cancelled occurrence and an EXDATE slot are kept
 * with `status: cancelled`: "was it cancelled?" is a question the owner asks. A rule this cannot expand keeps the
 * series as one event with its RRULE as text, reported.
 * @experimental
 */
export const envelopeOfIcs = (
  input: string | readonly ExportFile[],
  { provider, account, batchId, now = Date.now() }: IcsEnvelopeOptions,
): { envelope: RecordsEnvelope; issues: ImportIssue[] } => {
  const read = textsOf(input, "calendar.ics", (name) => hasExtension(name, "ics"))
  const issues: ImportIssue[] = [...read.issues]
  for (const other of read.others) issues.push({ file: other, message: "not an .ics file: not read" })
  const people = new Map<string, EnvelopeRecord>()
  const events = new Map<string, ReadEvent>()
  // A folder lists its files in no set order: the first file's copy of a shared event wins, so the same one each time.
  const files = [...read.files].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  for (const file of files) {
    const report = (message: string, line?: number) =>
      issues.push({ file: file.name, ...(line === undefined ? {} : { line }), message })
    if (!isIcs(file.text)) {
      report("not iCalendar: the file does not start with BEGIN:VCALENDAR")
      continue
    }
    const calendar = calendarOf(file.text)
    const calendarName =
      calendar.name === undefined
        ? undefined
        : clipped(calendar.name, 200, "the calendar's name (X-WR-CALNAME)", (why) => report(why))
    for (const { line, message } of calendar.unread) report(message, line)
    for (const block of calendar.events) {
      const at = block.line
      const uid = block.own.find((line) => nameOf(line) === "UID")
      const label = uid ? headOf(uid.text).value.trim() : "an event without UID"
      const start = block.own.find((line) => nameOf(line) === "DTSTART")
      const floating = start !== undefined && isFloating(start)
      // Only the event's own lines: an alarm left open inside it would keep readIcs from ever closing the event.
      const own = block.own.map((line) => withZones(line, calendar.zones))
      const text = ["BEGIN:VCALENDAR", "BEGIN:VEVENT", ...own, "END:VEVENT", "END:VCALENDAR"]
      const result = readIcs(text.join("\r\n"), calendar.floatingZone ?? "UTC", { overrides: true })
      const skipped = result.skipped[0]
      const event: IcsEvent | IcsOverride | undefined = result.events[0] ?? result.overrides[0]
      if (skipped || !event) {
        report(`${label}: ${skipped?.reason ?? "not read"}: left out`, at)
        continue
      }
      if (floating && calendar.floatingZone === undefined)
        report(`${label} has a time with no zone and the calendar names none (X-WR-TIMEZONE): read as UTC`, at)
      const kept = new Set([event.organizer?.email, ...(event.attendees ?? []).map(({ email }) => email)])
      for (const line of block.own.filter((one) => ["ATTENDEE", "ORGANIZER"].includes(nameOf(one)))) {
        const address = headOf(line.text).value.trim()
        if (!kept.has(address.replace(/^mailto:/i, "").toLowerCase()))
          report(`${label}: ${nameOf(line)} ${address} has no e-mail address: left out`, line.number)
      }
      const override = recurrenceIdOf(event)
      const written = override === undefined ? event.uid : `${event.uid}/${isoOf(override)}`
      const externalId = boundedId("ics:", written)
      const earlier = events.get(externalId)
      if (earlier) {
        report(`${externalId} is in ${earlier.file} already: left out`, at)
        continue
      }
      for (const one of [event.organizer, ...(event.attendees ?? [])]) {
        if (!one) continue
        const id = personId(one.email)
        const known = people.get(id)
        if (!known)
          people.set(id, {
            key: `person:${id}`,
            type: "person",
            external_id: id,
            operation: "upsert",
            fields: { email: one.email, ...(one.name ? { name: one.name } : {}) },
          })
        else if (one.name && known.fields?.name === undefined) known.fields = { ...known.fields, name: one.name }
      }
      const attendees = [...new Set((event.attendees ?? []).map(({ email }) => email))]
      if (attendees.length > 99) report(`${label} has ${attendees.length} attendees: the first 99 are kept`, at)
      const relations: RecordRelation[] = [
        ...(event.organizer
          ? [{ role: "organizer", type: "person", external_id: personId(event.organizer.email) }]
          : []),
        ...attendees.slice(0, 99).map((email) => ({ role: "attendees", type: "person", external_id: personId(email) })),
      ]
      events.set(externalId, {
        event,
        file: file.name,
        line: at,
        ...(calendarName ? { calendarName } : {}),
        floating,
        relations,
        report,
      })
    }
  }
  const records = expandedEvents([...events.values()], now)
  const unique = new Set<string>()
  return {
    envelope: {
      schema_version: 1,
      source: { provider, account, batch_id: batchId },
      records: [...people.values(), ...records],
    },
    // One slot after another repeats what its series' text gave, such as a clipped title.
    issues: issues.filter((issue) => {
      const key = JSON.stringify(issue)
      if (unique.has(key)) return false
      unique.add(key)
      return true
    }),
  }
}

/** Each event as a record; a series as its occurrences, an override in place of its slot. */
const expandedEvents = (events: readonly ReadEvent[], now: number): EnvelopeRecord[] => {
  const latest = events.reduce((most, { event }) => Math.max(most, startOf(event)), now)
  const window = { from: Number.MIN_SAFE_INTEGER, to: latest + HORIZON_MS }
  const expandable = new Set<string>()
  for (const { event, line, report } of events) {
    if (recurrenceIdOf(event) !== undefined || !event.recurrence?.length) continue
    const why = unexpandable(event.recurrence)
    if (why === null) expandable.add(event.uid)
    else report(`${event.uid}: ${why}: kept as one event with its rule as text`, line)
  }
  const overrides = new Map<string, Map<number, ReadEvent>>()
  for (const one of events) {
    const original = recurrenceIdOf(one.event)
    if (original === undefined || !expandable.has(one.event.uid)) continue
    const own = overrides.get(one.event.uid) ?? new Map<number, ReadEvent>()
    own.set(original, one)
    overrides.set(one.event.uid, own)
  }
  const records: EnvelopeRecord[] = []
  for (const one of events) {
    const { event } = one
    if (!expandable.has(event.uid)) {
      records.push(eventRecord(one))
      continue
    }
    if (recurrenceIdOf(event) !== undefined) continue
    // An all-day slot is named by its date at midnight UTC, as a RECURRENCE-ID date is read.
    const zone = "UTC"
    const changed = overrides.get(event.uid) ?? new Map<number, ReadEvent>()
    const slots = expandSeries(
      feedEntry(event, zone),
      window,
      [...changed].map(([original, read]) => ({ ...feedEntry(read.event, zone), originalStartsAt: original })),
    )
    const rrule = event.recurrence?.find((line) => /^RRULE[:;]/i.test(line))
    for (const slot of slots) {
      const original = slot.originalStartsAt as number
      records.push(eventRecord(changed.get(original) ?? one, { original, entry: slot, ...(rrule ? { rrule } : {}) }))
    }
  }
  return records
}
