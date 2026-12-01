import { zonedMoment } from "@wirecat/cli-base/query"
import { e164Of, type PhoneCountry } from "../phones.js"
import type { EnvelopeRecord, RecordRelation, RecordsEnvelope } from "../records.js"
import { hashed } from "../vcard.js"
import {
  boundedId,
  clipped,
  type ExportFile,
  hasExtension,
  type ImportIssue,
  isTimeZone,
  linesOf,
  textsOf,
} from "./files.js"

/** @experimental */
export type DateOrder = "dmy" | "mdy"

/** @experimental */
export interface WhatsappOptions {
  provider: string
  account: string
  batchId: string
  /** The owner's name as the export writes it: their messages are `out`. Left out, every message is `in`. */
  me?: string
  /** Day or month first, for a file whose dates cannot tell (no number above 12 in either place). */
  dateOrder?: DateOrder
  /** The zone the export's times were written in; the machine's when left out. The export names none. */
  timeZone?: string
  /** The country a sender's number without `+` is read in. */
  region?: PhoneCountry
}

const BIDI = /[\u200e\u200f\u202a-\u202e\u2066-\u2069\uFEFF]/g
const DATE = String.raw`(\d{1,4})[./-](\d{1,2})[./-](\d{1,4})`
const TIME = String.raw`(\d{1,2})[:.](\d{2})(?:[:.](\d{2}))?(?:[\s\u202f\u00a0]*([AaPp])\.?\s?[Mm]\.?)?`
const IOS = new RegExp(String.raw`^\[${DATE},?\s+${TIME}\]\s(.*)$`)
const ANDROID = new RegExp(String.raw`^${DATE},?\s+${TIME}\s[-–]\s(.*)$`)
const BODY_MAX = 20_000

interface Entry {
  line: number
  numbers: [string, string, string]
  hour: number
  minute: number
  second: string | undefined
  meridiem: string | undefined
  rest: string
  ios: boolean
}

const entryOf = (raw: string, line: number): Entry | undefined => {
  const text = raw.replace(/^[\u200e\u200f\u202a-\u202e\u2066-\u2069\uFEFF]+/, "")
  const ios = IOS.exec(text)
  const found = ios ?? ANDROID.exec(text)
  if (!found) return undefined
  const [, a = "", b = "", c = "", hour = "", minute = "", second, meridiem, rest = ""] = found
  return {
    line,
    numbers: [a, b, c],
    hour: Number(hour),
    minute: Number(minute),
    second,
    meridiem: meridiem?.toUpperCase(),
    rest,
    ios: ios !== null,
  }
}

/** Whether a text is a WhatsApp chat export: its first line that is not empty is a message line. @experimental */
export const isWhatsappChat = (text: string): boolean => {
  const first = linesOf(text).find((line) => line.trim() !== "")
  return first !== undefined && entryOf(first, 1) !== undefined
}

const pad = (value: number) => String(value).padStart(2, "0")

const wallOf = (entry: Entry, order: DateOrder): string | { error: string } => {
  const [a, b, c] = entry.numbers
  const bad = { error: `${entry.numbers.join("/")} ${entry.hour}:${pad(entry.minute)} is not a date and time` }
  if (a.length === 3 || (a.length !== 4 && c.length !== 2 && c.length !== 4)) return bad
  const [year, month, day] =
    a.length === 4
      ? [Number(a), Number(b), Number(c)]
      : [
          c.length === 2 ? 2000 + Number(c) : Number(c),
          Number(order === "dmy" ? b : a),
          Number(order === "dmy" ? a : b),
        ]
  let hour = entry.hour
  if (entry.meridiem !== undefined) {
    if (hour < 1 || hour > 12) return { error: `${hour} is no hour of a 12-hour clock` }
    hour = (hour % 12) + (entry.meridiem === "P" ? 12 : 0)
  }
  const check = new Date(Date.UTC(year, month - 1, day, hour, entry.minute))
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    entry.minute > 59 ||
    Number(entry.second ?? 0) > 59
  )
    return bad
  const seconds = entry.second === undefined ? "" : `:${entry.second}`
  return `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(entry.minute)}${seconds}`
}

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
const instantOf = (wall: string, zone: string): { at: number; shifted: boolean } => {
  try {
    return { at: zonedMoment(wall, zone, { start: 0, end: wall.length }), shifted: false }
  } catch {
    const utc = Date.parse(`${wall}Z`)
    return { at: utc - offsetAt(utc - offsetAt(utc, zone), zone), shifted: true }
  }
}

const folded = (name: string) => name.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim()

const OMITTED = /^(<media omitted>|(image|video|audio|sticker|GIF|document|Contact card) omitted)$/i

/** What a message's text says of a file it carried: the file's name, or that the export left it out. */
const mediaOf = (text: string): Record<string, unknown> => {
  const first = (text.split("\n")[0] ?? "").replace(BIDI, "").trim()
  const attached = /^<attached: (.+)>$/.exec(first)?.[1] ?? /^(.+\.\w{2,5}) \(file attached\)$/.exec(first)?.[1]
  if (attached) return { attachment: attached.trim() }
  return OMITTED.test(first) ? { media_omitted: true } : {}
}

/**
 * An iOS notice (encryption, someone added) starts its text with a left-to-right mark, but so do a shared location and
 * a media line: one with a link or a file is a message.
 */
const isIosNotice = (text: string) =>
  text.startsWith("\u200e") && Object.keys(mediaOf(text)).length === 0 && !/https?:\/\//.test(text)

/** `WhatsApp Chat with Lena.txt`, `WhatsApp Chat - Lena.zip`: the chat's name, when the file's name holds it. */
const chatTitleOf = (base: string) => /WhatsApp Chat (?:with|-) (.+?)(?:\.(?:txt|zip))?$/i.exec(base)?.[1]?.trim()

/**
 * What names a chat, wherever the caller found it: a loose file's own name, and for `_chat.txt`, which every iOS
 * export holds, the zip or folder it is in.
 */
const baseOf = (name: string) => {
  const parts = name.split(/[\\/]/)
  const file = parts[parts.length - 1] ?? name
  return file.toLowerCase() === "_chat.txt" && parts.length > 1 ? (parts[parts.length - 2] as string) : file
}

const personOf = (sender: string) => boundedId("whatsapp:", `whatsapp:${sender}`)

const PHONE_LIKE = /^\+?[\d\s().-]{6,}$/

interface Parsed {
  wall: string
  at: number
  sender: string
  text: string
  line: number
}

const orderOf = (entries: readonly Entry[]): DateOrder | "both" | undefined => {
  let dmy = false
  let mdy = false
  for (const { numbers } of entries) {
    if (numbers[0].length === 4) continue
    if (Number(numbers[0]) > 12) dmy = true
    if (Number(numbers[1]) > 12) mdy = true
  }
  return dmy && mdy ? "both" : dmy ? "dmy" : mdy ? "mdy" : undefined
}

/**
 * WhatsApp's "Export chat" files (`.txt`, or the zip that holds one) as a records envelope: one thread per file,
 * messages of kind `whatsapp`, and one person per sender, keyed by the name as the file writes it. Times are read in
 * `timeZone`; day or month first is read from the file, else from `dateOrder`, else the file is refused. Notices
 * without a sender (encryption, someone joined) are issues, not messages.
 * @experimental
 */
export const envelopeOfWhatsapp = (
  input: string | readonly ExportFile[],
  { provider, account, batchId, me, dateOrder, timeZone: given, region: givenRegion }: WhatsappOptions,
): { envelope: RecordsEnvelope; issues: ImportIssue[]; timeZone: string } => {
  const timeZone = given ?? Intl.DateTimeFormat().resolvedOptions().timeZone
  const region = givenRegion?.toLowerCase() as PhoneCountry | undefined
  const read = textsOf(input, "chat.txt", (name) => hasExtension(name, "txt"))
  const issues: ImportIssue[] = [...read.issues]
  const media = read.others.length
  if (media > 0)
    issues.push({
      file: read.others[0] as string,
      message: `${media} other file${media === 1 ? "" : "s"} (media) not read: a message keeps an attached file's name`,
    })
  const envelope = (records: EnvelopeRecord[]): RecordsEnvelope => ({
    schema_version: 1,
    source: { provider, account, batch_id: batchId },
    ...(region === undefined ? {} : { options: { phone_region: region } }),
    records,
  })
  if (!isTimeZone(timeZone)) {
    issues.push({ file: read.files[0]?.name ?? "", message: `${timeZone} is not a time zone such as Europe/Madrid` })
    return { envelope: envelope([]), issues, timeZone }
  }
  const people = new Map<string, EnvelopeRecord>()
  const messages: EnvelopeRecord[] = []
  const owner = me === undefined ? undefined : folded(me.replace(BIDI, ""))
  for (const file of read.files) {
    const report = (message: string, line?: number) =>
      issues.push({ file: file.name, ...(line === undefined ? {} : { line }), message })
    const entries: Entry[] = []
    const before: number[] = []
    const lines = linesOf(file.text)
    for (const [index, raw] of lines.entries()) {
      const entry = entryOf(raw, index + 1)
      const last = entries[entries.length - 1]
      if (entry) entries.push(entry)
      else if (last) last.rest += `\n${raw}`
      else if (raw.trim() !== "") before.push(index + 1)
    }
    if (entries.length === 0) {
      report("not a WhatsApp chat export: no line reads [date, time] Name: text or date, time - Name: text")
      continue
    }
    for (const line of before) report("before the first message: left out", line)
    const found = orderOf(entries)
    if (found === "both") {
      report("some dates have the day above 12 first and others second: the file is not read")
      continue
    }
    if (found !== undefined && dateOrder !== undefined && found !== dateOrder) {
      report(`dateOrder is ${dateOrder} but the file's dates are ${found}: the file is not read`)
      continue
    }
    // A year written first is always followed by the month: no order to tell.
    const order = found ?? dateOrder ?? (entries.every(({ numbers }) => numbers[0].length === 4) ? "dmy" : undefined)
    if (order === undefined) {
      report('the dates cannot tell whether the day or the month comes first: pass dateOrder "dmy" or "mdy"')
      continue
    }
    const parsed: Parsed[] = []
    for (const entry of entries) {
      const wall = wallOf(entry, order)
      if (typeof wall !== "string") {
        report(`${wall.error}: left out`, entry.line)
        continue
      }
      const colon = entry.rest.indexOf(": ")
      const sender = colon < 0 ? "" : entry.rest.slice(0, colon).replace(BIDI, "").trim()
      const text = colon < 0 ? "" : entry.rest.slice(colon + 2)
      if (!sender || (entry.ios && isIosNotice(text))) {
        report(`a notice, not a message: left out (${entry.rest.replace(BIDI, "").split("\n")[0]})`, entry.line)
        continue
      }
      const { at, shifted } = instantOf(wall, timeZone)
      if (shifted)
        report(
          `${wall} is skipped or repeated by a clock change in ${timeZone}: read at the earlier offset`,
          entry.line,
        )
      parsed.push({ wall, at, sender, text: text.replace(/^\u200e/, "").replace(/\n+$/, ""), line: entry.line })
    }
    const first = parsed[0]
    if (!first) {
      report("no message in the file")
      continue
    }
    const base = baseOf(file.name)
    const title = chatTitleOf(base)
    const thread = hashed("whatsapp:", [base, first.wall])
    const senders = [...new Set(parsed.map(({ sender }) => sender))]
    const others = senders.filter((sender) => folded(sender) !== owner)
    if (owner !== undefined && others.length === senders.length)
      report(`no message is from ${me}: every message is read as incoming`)
    for (const sender of others) {
      const id = personOf(sender)
      if (people.has(id)) continue
      const phone = PHONE_LIKE.test(sender) ? (e164Of(sender, region) ?? undefined) : undefined
      if (PHONE_LIKE.test(sender) && phone === undefined) {
        const where = region === undefined ? " and no region was given" : ` in ${region}`
        report(`${sender} has no country code${where}: kept as a name, not matched`)
      }
      people.set(id, {
        key: `person:${id}`,
        type: "person",
        external_id: id,
        operation: "upsert",
        fields: { name: sender, handle: sender, ...(phone === undefined ? {} : { phone }) },
      })
    }
    if (others.length > 99) report(`${others.length} people wrote here: each message names the first 99 as recipients`)
    const seen = new Map<string, number>()
    for (const message of parsed) {
      const out = owner !== undefined && folded(message.sender) === owner
      const twin = [message.wall, message.sender, message.text].join("\n")
      const index = seen.get(twin) ?? 0
      seen.set(twin, index + 1)
      const id = hashed("whatsapp:", [thread, message.wall, message.sender, String(index), message.text])
      const recipients = others.filter((one) => one !== message.sender).slice(0, 99)
      const relations: RecordRelation[] = [
        ...(out ? [] : [{ role: "sender", type: "person", external_id: personOf(message.sender) }]),
        ...recipients.map((one) => ({ role: "recipients", type: "person", external_id: personOf(one) })),
      ]
      messages.push({
        key: `message:${id}`,
        type: "message",
        external_id: id,
        operation: "upsert",
        fields: {
          kind: "whatsapp",
          direction: out ? "out" : "in",
          thread,
          ...(title ? { name: title } : {}),
          body: clipped(message.text, BODY_MAX, "the message", (why) => report(why, message.line)),
          sent_at: new Date(message.at).toISOString(),
          ...mediaOf(message.text),
        },
        relations,
      })
    }
    if (owner === undefined) report("no me was given: every message is read as incoming, the owner's too")
  }
  return { envelope: envelope([...people.values(), ...messages]), issues, timeZone }
}
