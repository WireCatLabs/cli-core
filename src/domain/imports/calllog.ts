import type { PhoneCountry } from "../phones.js"
import type { EnvelopeRecord, RecordsEnvelope } from "../records.js"
import { type ExportFile, hasExtension, type ImportIssue, isTimeZone, linesOf, tableOf, textsOf } from "./files.js"
import { clockOf, type DateOrder, dayOf, instantOf, needsNoOrder, orderOfDates } from "./wall-time.js"

/** @experimental */
export interface CallLogOptions {
  provider: string
  account: string
  batchId: string
  /** Day or month first, for a CSV whose dates cannot tell. */
  dateOrder?: DateOrder
  /** The zone a CSV's times were written in; the machine's when left out. An XML backup's times carry no zone. */
  timeZone?: string
  /** The country a number without `+` is read in. */
  region?: PhoneCountry
}

const XML_ROOT = /^\s*(?:<\?xml[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<calls[\s>/]/

/**
 * Whether a text is a call log backup as SMS Backup & Restore writes it: a `<calls>` root of `<call …/>` elements
 * (https://www.synctech.com.au/sms-backup-restore/fields-in-xml-backup-files/).
 * @experimental
 */
export const isCallLogXml = (text: string): boolean => XML_ROOT.test(text.replace(/^﻿/, "").slice(0, 4096))

const NUMBER = ["number", "phone number", "phone", "phone_number", "telephone", "caller number"]
const NAME = ["name", "contact name", "contact", "contact_name", "caller", "cached name", "display name"]
const WHEN = ["date", "call date", "date/time", "datetime", "date and time", "time stamp", "timestamp", "start time"]
const CLOCK = ["time", "call time"]
const DURATION = ["duration", "duration (s)", "duration (sec)", "duration(s)", "call duration", "seconds"]
const TYPE = ["type", "call type", "direction", "calltype"]

/** A records sheet names `external_id`: wcat's own `event` template is a table, never a phone's log. */
const isHeader = (cells: string[]) =>
  !cells.includes("external_id") &&
  NUMBER.some((one) => cells.includes(one)) &&
  WHEN.some((one) => cells.includes(one)) &&
  TYPE.some((one) => cells.includes(one)) &&
  DURATION.some((one) => cells.includes(one))

/**
 * Whether a text is a call log CSV as Android backup apps write it: a number, a date, a duration and a call type
 * column (`Name,Number,Date,Time,Duration,Type`).
 * @experimental
 */
export const isCallLogCsv = (text: string): boolean => {
  const head = linesOf(text).slice(0, 10).join("\n")
  return tableOf(head, isHeader) !== undefined
}

type Direction = "in" | "out" | "missed"

/**
 * Android's call types (https://developer.android.com/reference/android/provider/CallLog.Calls#TYPE): the store
 * knows in, out and missed, so a voicemail, a rejected, a blocked or an elsewhere-answered call is a missed one that
 * keeps what it was in its description.
 */
const ANDROID_TYPES: Record<string, { direction: Direction; what?: string }> = {
  "1": { direction: "in" },
  "2": { direction: "out" },
  "3": { direction: "missed" },
  "4": { direction: "missed", what: "Voicemail" },
  "5": { direction: "missed", what: "Rejected" },
  "6": { direction: "missed", what: "Blocked" },
  "7": { direction: "missed", what: "Answered on another device" },
}

const WORDS: Record<string, { direction: Direction; what?: string }> = {
  incoming: { direction: "in" },
  received: { direction: "in" },
  in: { direction: "in" },
  inbound: { direction: "in" },
  outgoing: { direction: "out" },
  dialed: { direction: "out" },
  dialled: { direction: "out" },
  out: { direction: "out" },
  outbound: { direction: "out" },
  missed: { direction: "missed" },
  voicemail: ANDROID_TYPES["4"] as { direction: Direction; what?: string },
  rejected: ANDROID_TYPES["5"] as { direction: Direction; what?: string },
  declined: ANDROID_TYPES["5"] as { direction: Direction; what?: string },
  blocked: ANDROID_TYPES["6"] as { direction: Direction; what?: string },
  ...ANDROID_TYPES,
}

const typeOf = (value: string) =>
  WORDS[
    value
      .trim()
      .toLowerCase()
      .replace(/ call$/, "")
  ]

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }

const decoded = (value: string) =>
  value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name.startsWith("#x") || name.startsWith("#X")) return String.fromCodePoint(Number.parseInt(name.slice(2), 16))
    if (name.startsWith("#")) return String.fromCodePoint(Number(name.slice(1)))
    return ENTITIES[name.toLowerCase()] ?? whole
  })

const attributesOf = (element: string) => {
  const found: Record<string, string> = {}
  for (const [, name = "", value = ""] of element.matchAll(/([\w:-]+)\s*=\s*"([^"]*)"/g)) found[name] = decoded(value)
  for (const [, name = "", value = ""] of element.matchAll(/([\w:-]+)\s*=\s*'([^']*)'/g)) found[name] = decoded(value)
  return found
}

/** Very old backups write -1, -2 or -3 for a number the network withheld (synctech's field page). */
const isHidden = (number: string) => number === "" || /^-\d$/.test(number)

/** SMS Backup & Restore writes `(Unknown)` for a number no contact has. */
const nameOf = (value: string) => (value.trim() === "" || value.trim() === "(Unknown)" ? undefined : value.trim())

const DURATION_CLOCK = /^(?:(\d+):)?(\d{1,2}):(\d{2})$/

/** Seconds, or `h:mm:ss` / `m:ss` as some apps write them. */
const secondsOf = (value: string): number | undefined => {
  const cell = value.trim().replace(/\s*(s|sec|secs|seconds)$/i, "")
  if (/^\d+$/.test(cell)) return Number(cell)
  const clock = DURATION_CLOCK.exec(cell)
  if (!clock) return undefined
  return Number(clock[1] ?? 0) * 3600 + Number(clock[2]) * 60 + Number(clock[3])
}

interface Call {
  at: number
  direction: Direction
  what?: string
  number?: string
  name?: string
  duration: number
}

/** The digits of the number as written: an id read through a region would change with it. */
const callId = (call: Call) => `call:${call.number?.replace(/[^\d+]/g, "")}:${call.at}`

const recordOf = (call: Call): EnvelopeRecord => {
  const id = callId(call)
  return {
    key: `event:${id}`,
    type: "event",
    external_id: id,
    operation: "upsert",
    fields: {
      kind: "call",
      direction: call.direction,
      ...(call.number === undefined ? {} : { phone: call.number }),
      ...(call.name === undefined ? {} : { name: call.name }),
      started_at: new Date(call.at).toISOString(),
      duration: call.direction === "missed" ? 0 : call.duration,
      ...(call.what === undefined ? {} : { description: call.what }),
    },
  }
}

const xmlCalls = (name: string, text: string, report: (message: string, line?: number) => void): Call[] => {
  const calls: Call[] = []
  const lines = text.split("\n")
  let line = 0
  let offset = 0
  for (const found of text.matchAll(/<call\s[^>]*>/g)) {
    while (line < lines.length && offset + (lines[line]?.length ?? 0) < (found.index ?? 0)) {
      offset += (lines[line]?.length ?? 0) + 1
      line++
    }
    const at = line + 1
    const one = attributesOf(found[0])
    const date = Number(one.date)
    const type = ANDROID_TYPES[one.type ?? ""]
    if (!Number.isFinite(date) || date <= 0) {
      report(`a call with no date (${one.date ?? "none"}): left out`, at)
      continue
    }
    if (!type) {
      report(`call type ${one.type ?? "none"} is none of Android's 1-7: left out`, at)
      continue
    }
    const number = one.number ?? ""
    const name = nameOf(one.contact_name ?? "")
    calls.push({
      at: date,
      ...type,
      ...(isHidden(number) ? {} : { number }),
      ...(name === undefined ? {} : { name }),
      duration: Number(one.duration ?? 0) || 0,
    })
  }
  if (calls.length === 0 && !/<call\s/.test(text)) report(`${name} holds no <call> element`)
  return calls
}

const csvCalls = (
  text: string,
  order: DateOrder | undefined,
  timeZone: string,
  report: (message: string, line?: number) => void,
): Call[] => {
  const table = tableOf(text, isHeader)
  if (!table) return []
  const calls: Call[] = []
  for (const row of table.rows) {
    if (row.cells.every((cell) => cell.trim() === "")) continue
    const when = table.cell(row, ...WHEN)
    const type = typeOf(table.cell(row, ...TYPE))
    if (!type) {
      report(
        `call type "${table.cell(row, ...TYPE)}" is none of incoming, outgoing, missed, rejected: left out`,
        row.line,
      )
      continue
    }
    let at: number | undefined
    if (/^\d{10,13}$/.test(when)) at = when.length === 13 ? Number(when) : Number(when) * 1000
    else {
      const [date = "", ...rest] = when.split(/\s+|T(?=\d)/)
      const day = dayOf(date, order)
      const clock = clockOf(rest.join(" ") || table.cell(row, ...CLOCK) || "00:00")
      if (day !== undefined && clock !== undefined) {
        const read = instantOf(`${day}T${clock}`, timeZone)
        if (read.shifted)
          report(`${day} ${clock} is skipped or repeated by a clock change in ${timeZone}: read at the earlier offset`)
        at = read.at
      }
    }
    if (at === undefined) {
      report(
        `"${[when, table.cell(row, ...CLOCK)].filter(Boolean).join(" ")}" is not a date and time: left out`,
        row.line,
      )
      continue
    }
    const duration = secondsOf(table.cell(row, ...DURATION) || "0")
    if (duration === undefined) report(`duration "${table.cell(row, ...DURATION)}" is not seconds: read as 0`, row.line)
    const number = table.cell(row, ...NUMBER)
    const name = nameOf(table.cell(row, ...NAME))
    calls.push({
      at,
      ...type,
      ...(isHidden(number) ? {} : { number }),
      ...(name === undefined ? {} : { name }),
      duration: duration ?? 0,
    })
  }
  return calls
}

/** The date cells of a CSV, for telling day and month apart across every file of the export. */
const datesOf = (text: string): string[] => {
  const table = tableOf(text, isHeader)
  if (!table) return []
  return table.rows
    .map((row) => table.cell(row, ...WHEN).split(/\s+|T(?=\d)/)[0] ?? "")
    .filter((cell) => cell !== "" && !/^\d{10,13}$/.test(cell))
}

/**
 * A phone's call log as a records envelope of `event` records of kind `call`: SMS Backup & Restore's calls XML, or a
 * call log CSV (number, date, time, duration, type). One record per call, keyed by its number and start, so an
 * overlapping backup adds no copies. A CSV's times are read in `timeZone`; its day and month order from its dates
 * (every file of the export together), else `dateOrder`, else the CSV is refused.
 * @experimental
 */
export const envelopeOfCallLog = (
  input: string | readonly ExportFile[],
  { provider, account, batchId, dateOrder, timeZone: given, region }: CallLogOptions,
): { envelope: RecordsEnvelope; issues: ImportIssue[]; timeZone: string } => {
  const timeZone = given ?? Intl.DateTimeFormat().resolvedOptions().timeZone
  const read = textsOf(input, "calls.xml", (name) => hasExtension(name, "xml") || hasExtension(name, "csv"))
  const issues: ImportIssue[] = [...read.issues]
  const envelope = (records: EnvelopeRecord[]): RecordsEnvelope => ({
    schema_version: 1,
    source: { provider, account, batch_id: batchId },
    ...(region === undefined ? {} : { options: { phone_region: region.toLowerCase() } }),
    records,
  })
  for (const other of read.others) issues.push({ file: other, message: "not a call log: not read" })
  const csv = read.files.filter((file) => !isCallLogXml(file.text) && isCallLogCsv(file.text))
  if (csv.length > 0 && !isTimeZone(timeZone)) {
    issues.push({ file: csv[0]?.name ?? "", message: `${timeZone} is not a time zone such as Europe/Madrid` })
    return { envelope: envelope([]), issues, timeZone }
  }
  const dates = csv.flatMap((file) => datesOf(file.text))
  const found = orderOfDates(dates)
  const conflict = found !== undefined && found !== "both" && dateOrder !== undefined && found !== dateOrder
  const order = found === "both" || conflict ? undefined : (found ?? dateOrder)
  const records = new Map<string, EnvelopeRecord>()
  for (const file of read.files) {
    const report = (message: string, line?: number) =>
      issues.push({ file: file.name, ...(line === undefined ? {} : { line }), message })
    let calls: Call[]
    if (isCallLogXml(file.text)) calls = xmlCalls(file.name, file.text, report)
    else if (!csv.includes(file)) {
      report(
        /<smses[\s>]/.test(file.text.slice(0, 4096))
          ? "an SMS backup, not a call log: not read"
          : "not a call log (SMS Backup & Restore's calls XML, or a CSV of number, date, duration and type): not read",
      )
      continue
    } else if (found === "both") {
      report("some dates have the day above 12 first and others second: the file is not read")
      continue
    } else if (conflict) {
      report(`dateOrder is ${dateOrder} but the dates are ${found}: the file is not read`)
      continue
    } else if (order === undefined && !needsNoOrder(datesOf(file.text))) {
      report('the dates cannot tell whether the day or the month comes first: pass dateOrder "dmy" or "mdy"')
      continue
    } else calls = csvCalls(file.text, order, timeZone, report)
    const hidden = calls.filter((call) => call.number === undefined).length
    // The store keeps a call by its number: one the network withheld has nothing to be kept by.
    if (hidden > 0) report(`${hidden} call${hidden === 1 ? "" : "s"} from a hidden number: left out`)
    for (const call of calls) {
      if (call.number === undefined) continue
      const record = recordOf(call)
      if (records.has(record.external_id)) report(`a second call from ${call.number} at the same moment: kept once`)
      records.set(record.external_id, record)
    }
  }
  return { envelope: envelope([...records.values()]), issues, timeZone }
}
