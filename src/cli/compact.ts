import { visibleControls } from "@wirecat/cli-base"
import { metaOf } from "@wirecat/cli-base/commands"
import type { NextStep } from "@wirecat/cli-base/standards"
import type { Command } from "commander"
import { localIso } from "../domain/moment.js"
import { ENTITIES } from "../entities/index.js"
import { answerRow } from "./answer-entity.js"
import type { Body } from "./envelope.js"
import { STATUS_ROWS } from "./project-status-rows.js"

/** How one column prints. `text` by default. @experimental */
export type RowValue = "text" | "time" | "day" | "count" | "files" | "reply" | "forward"

export interface RowColumn {
  /** A snake_case field path in the item (`sender_name`, `last.timestamp`); of several, the first that is set. */
  field: string | readonly string[]
  as?: RowValue
  /** Printed for a field that is `true`, and after a count: `{ field: ["sender_is_me", "sender_name"], tag: "me" }`. */
  tag?: string
  /** Printed before a text value, so a bare id says what it is: `proposed 17079`. */
  prefix?: string
  /**
   * Printed on every row, never said once in the header nor left out as a repeat: who wrote a line, which an agent
   * read as the chat's other side when only a `# sender_is_me: me` header said it (stage-2 miss F13).
   */
  keep?: boolean
}

export interface RowShape {
  /** Printed in order, joined by " · "; the first is the ref. A missing value is left out. */
  columns: readonly RowColumn[]
  /** The free text, printed last; the first non-empty field wins. */
  text?: readonly string[]
  /**
   * Characters of that text kept, where this row's answer already sized it: a search hit's short record whole. The
   * default is `TEXT_CHARS`; `--full` keeps all.
   */
  chars?: number
  /** An item answer's lists, drawn as rows of another entity: `{ items: "evidence_item" }`. */
  sections?: Readonly<Record<string, string>>
  /** An item answer's fields printed whole, never cut: a cursor that is pasted back. */
  whole?: readonly string[]
  /** An item answer's fields left out: bookkeeping an agent reads in `--json` if it ever needs it. */
  hidden?: readonly string[]
  /**
   * An item answer drawn as the one row a list of it draws, not as `key: value` lines; its `sections` still follow
   * as rows. Opt-in: a `show` whose help promises one line under `--compact`.
   */
  oneLine?: boolean
  /**
   * A list in each item drawn under its row, one indented line per entry led by the list's name: a search hit's
   * `later` records, or a summary's `next_steps` texts. A single record is one line: a hit's `read` command. Each line's text is cut to `chars` (default 200), and kept
   * whole with `--full`. Several lists draw in the order given.
   */
  under?: UnderList | readonly UnderList[]
}

/** One list drawn under a row: its field, the row each entry draws as, and the characters of text kept. */
export interface UnderList {
  field: string
  row: RowShape
  chars?: number
}

/** @experimental */
export interface CompactOptions {
  /** IANA zone for times; the answer's `meta.timezone` wins. */
  timezone: string
  /** Characters of text kept per row; 0 keeps all (`--full`). Default 400. */
  textChars?: number
}

export const TEXT_CHARS = 400
const UNDER_CHARS = 200

const sender: RowColumn = { field: ["sender_is_me", "sender_name"], tag: "me", keep: true }
const messageRow: RowShape = {
  columns: [
    { field: "ref" },
    { field: "timestamp", as: "time" },
    { field: "chat_title" },
    sender,
    { field: ["reply_to_id", "reply_to.id"], as: "reply" },
    { field: "forwarded_from", as: "forward" },
    { field: "attachments", as: "files" },
  ],
  text: ["text", "transcript", "excerpt"],
}

const linkedChatColumns: RowColumn[] = [
  { field: "ref" },
  { field: "title" },
  { field: "purpose" },
  { field: "proposed", prefix: "proposed" },
]

/** `projects evidence`: its items, the chats it read and left out, and its members. */
const EVIDENCE_ROWS: Readonly<Record<string, RowShape>> = {
  project_evidence: {
    columns: [],
    sections: {
      items: "evidence_item",
      linked_chats: "linked_chat",
      left_out: "linked_chat.left_out",
      members: "evidence_member",
    },
    whole: ["checkpoint"],
  },
  evidence_item: {
    columns: [
      { field: "ref" },
      { field: "at", as: "day" },
      { field: "context" },
      { field: "proposed", prefix: "proposed" },
    ],
    text: ["text"],
  },
  linked_chat: {
    columns: [
      ...linkedChatColumns,
      { field: "state" },
      { field: "items", as: "count", tag: "items" },
      { field: "capped", tag: "capped" },
      { field: "score", prefix: "score" },
      { field: "sync_command" },
    ],
  },
  "linked_chat.left_out": {
    columns: [
      ...linkedChatColumns,
      { field: "messages", as: "count", tag: "messages" },
      { field: "first_at", as: "day" },
      { field: "last_at", as: "day" },
      { field: "read_command" },
    ],
  },
  evidence_member: {
    columns: [
      { field: "person" },
      { field: "state" },
      { field: "proposed", prefix: "proposed" },
      { field: "score", prefix: "score" },
    ],
  },
}

/**
 * `meetings show` and `meetings summary`: a summary is what a person opens the meeting to read, a note a recordings
 * rule wrote included, so its text is whole and its sections and next steps follow it; who took part is one row each.
 */
const MEETING_ROWS: Readonly<Record<string, RowShape>> = {
  meeting_details: {
    columns: [],
    sections: { participants: "meeting_details.participant", summaries: "meeting_summary" },
  },
  "meeting_details.participant": {
    columns: [{ field: "name" }, { field: "email" }, { field: "role" }, { field: "person.ref" }],
  },
  meeting_summary: {
    columns: [
      { field: "id", prefix: "summary" },
      { field: "source" },
      { field: "updated_at", as: "day" },
      { field: "title" },
      { field: "overview" },
    ],
    text: ["content"],
    chars: 0,
    under: [
      { field: "sections", row: { columns: [{ field: "label" }], text: ["text"] } },
      { field: "next_steps", row: { columns: [] } },
    ],
  },
}

/** Rows for cli-core's shared entities. @experimental */
export const SHARED_ROWS: Readonly<Record<string, RowShape>> = {
  message: messageRow,
  "message.summary": messageRow,
  "message.hit": {
    columns: [
      { field: "ref" },
      { field: "timestamp", as: "time" },
      { field: "chat_title" },
      sender,
      { field: "attachments", as: "files" },
    ],
    text: ["excerpt", "text"],
  },
  chat: {
    columns: [
      { field: "ref" },
      { field: "title" },
      { field: "kind" },
      { field: "unread_count", as: "count", tag: "unread" },
      { field: "last_message_at", as: "time" },
    ],
  },
  // A tracker's issue by its key and its state's name, not the store's ids; a comment hit by its issue's key.
  tracker_issue: {
    columns: [{ field: ["key", "external_id"] }, { field: "title" }, { field: ["state_name", "state"] }],
  },
  tracker_hit: {
    columns: [
      { field: ["key", "issue_key", "external_id"] },
      { field: ["title", "name"] },
      { field: ["state_name", "author_name"] },
    ],
    text: ["body", "description", "excerpt"],
  },
  ...STATUS_ROWS,
  ...EVIDENCE_ROWS,
  ...MEETING_ROWS,
}

/** Any record: what names it, what it is called, what state it is in, then what it says. @experimental */
export const GENERIC_ROW: RowShape = {
  columns: [
    { field: ["key", "ref", "id"] },
    { field: ["title", "name", "path"] },
    { field: ["state", "status", "due_at"] },
  ],
  text: ["text", "excerpt"],
}

/** @experimental */
export type RowsResolver = (command: Command | undefined) => RowShape | undefined

/** An app's own rows by entity name (or `name.view`). @experimental */
export type RowTable = Readonly<Record<string, RowShape>>

/**
 * The row an entity named in a section is drawn with: the app's, the shared one, else the generic one.
 * @experimental
 */
export const rowsOfEntity =
  (table: RowTable = {}) =>
  (entity: string): RowShape =>
    (Object.hasOwn(table, entity) ? table[entity] : undefined) ?? SHARED_ROWS[entity] ?? GENERIC_ROW

const declaredNames = (command: Command | undefined): string[] => {
  const output = command ? metaOf(command).output : undefined
  if (!output) return []
  return output.view ? [`${output.entity}.${output.view}`, output.entity] : [output.entity]
}

/** An app's own rows by entity name, as `entityFields` takes its fields; a shared name is refused. @experimental */
export const entityRows = (table: RowTable): RowsResolver => {
  const shared = Object.keys(table).filter((name) => name in ENTITIES || name in SHARED_ROWS)
  if (shared.length > 0) throw new Error(`entityRows: ${shared.join(", ")} is cli-core's entity; name yours apart`)
  return (command) => {
    const name = declaredNames(command).find((one) => Object.hasOwn(table, one))
    return name === undefined ? undefined : table[name]
  }
}

/** The row a command's answer is drawn with: its own, its app's, the shared one, else the generic one. @experimental */
export const rowShapeOf = (command: Command | undefined, resolve?: RowsResolver): RowShape => {
  const own = answerRow(command) ?? resolve?.(command)
  if (own) return own
  const shared = declaredNames(command).find((name) => Object.hasOwn(SHARED_ROWS, name))
  return shared === undefined ? GENERIC_ROW : (SHARED_ROWS[shared] as RowShape)
}

type Fields = Record<string, unknown>
const isFields = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const present = (value: unknown) =>
  value !== null && value !== undefined && value !== "" && value !== false && !(Array.isArray(value) && !value.length)

const at = (item: Fields, path: string): unknown =>
  path.split(".").reduce<unknown>((value, key) => (isFields(value) ? value[key] : undefined), item)

const fieldsOfColumn = (field: RowColumn["field"]): readonly string[] => (typeof field === "string" ? [field] : field)

// A record or a list is not one value; a file list is the only column that reads one, by its own path.
const printable = (value: unknown, column?: RowColumn) =>
  present(value) &&
  (column?.as === "files" || column?.as === "forward" || column?.as === "reply" || !isListOrRecord(value))
const isListOrRecord = (value: unknown) => typeof value === "object" && value !== null

const firstSet = (item: Fields, field: RowColumn["field"], column?: RowColumn): unknown =>
  fieldsOfColumn(field)
    .map((path) => at(item, path))
    .find((value) => printable(value, column))

const sourceOf = (item: Fields, column: RowColumn): string | undefined =>
  fieldsOfColumn(column.field).find((path) => printable(at(item, path), column))

// Whitespace runs become one space and control or direction characters show, so a text cannot start a row of its own.
const clean = (text: string): string => visibleControls(text.replace(/\s+/g, " ").trim())

const BLOCK = /^(⟦untrusted:([0-9a-f]{16}) [^⟦⟧]*⟧)([^⟦⟧]*)(⟦\/untrusted:\2⟧)$/su

const cut = (text: string, chars: number): string => {
  if (chars <= 0) return text
  // A marked text loses its inside, never its closing marker, or the rest of the row would read as inside it.
  const block = BLOCK.exec(text)
  if (block) return `${block[1]}${cut(block[3] ?? "", chars)}${block[4]}`
  const letters = Array.from(text)
  return letters.length <= chars ? text : `${letters.slice(0, chars).join("")}…(+${letters.length - chars})`
}

interface Clock {
  zone: string
  parts: (iso: string) => { date: string; time: string; offset: string } | undefined
}

const clockFor = (zone: string): Clock => {
  const format = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })
  return {
    zone,
    parts: (iso) => {
      const ms = Date.parse(iso)
      if (Number.isNaN(ms)) return undefined
      const part = Object.fromEntries(format.formatToParts(ms).map(({ type, value }) => [type, value]))
      return {
        date: `${part.year}-${part.month}-${part.day}`,
        time: `${part.hour}:${part.minute}`,
        offset: localIso(ms, zone).slice(23),
      }
    },
  }
}

const duration = (seconds: number) => {
  const whole = Math.round(seconds)
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`
}

const fileTag = (file: unknown): string | undefined => {
  if (!isFields(file)) return undefined
  const kind = typeof file.kind === "string" && file.kind !== "" ? file.kind : "file"
  const extra =
    typeof file.duration === "number" ? duration(file.duration) : typeof file.name === "string" ? file.name : ""
  return `[${clean(extra ? `${kind} ${extra}` : kind)}]`
}

interface Cell {
  text: string
  /** The date, in the answer's zone, for the header's span. */
  date?: string
  /** A `time` cell's clock time alone, printed under a day line. */
  time?: string
}

const cellOf = (item: Fields, column: RowColumn, clock: Clock): Cell | undefined => {
  const value = firstSet(item, column.field, column)
  if (!present(value)) return undefined
  switch (column.as) {
    case "time":
    case "day": {
      // Some answers keep their times as epoch milliseconds.
      const iso = typeof value === "number" && Number.isFinite(value) ? new Date(value).toISOString() : value
      if (typeof iso !== "string") return undefined
      const parts = clock.parts(iso)
      if (!parts) return { text: clean(iso) }
      // The whole date with its year, and the offset: an agent read `06-10` as 6 October.
      const time = `${parts.time} ${parts.offset}`
      return column.as === "day"
        ? { text: parts.date, date: parts.date }
        : { text: `${parts.date} ${time}`, date: parts.date, time }
    }
    case "count":
      return typeof value === "number" && value !== 0
        ? { text: column.tag ? `${value} ${column.tag}` : String(value) }
        : undefined
    case "files": {
      const tags = (Array.isArray(value) ? value : [value]).map(fileTag).filter((tag) => tag !== undefined)
      return tags.length ? { text: tags.join(" ") } : undefined
    }
    case "reply": {
      const id = isFields(value) ? value.id : value
      return typeof id === "string" || typeof id === "number" ? { text: `↳#${clean(String(id))}` } : undefined
    }
    case "forward": {
      const name = isFields(value) ? value.sender_name : value
      return { text: typeof name === "string" && name !== "" ? `↪ ${clean(name)}` : "↪" }
    }
    default:
      if (value === true) return column.tag ? { text: column.tag } : undefined
      if (typeof value === "string" || typeof value === "number")
        return { text: clean(column.prefix ? `${column.prefix} ${value}` : String(value)) }
      return undefined
  }
}

const textOf = (item: Fields, shape: RowShape): string | undefined => {
  const value = (shape.text ?? [])
    .map((field) => at(item, field))
    .find((one) => typeof one === "string" && present(one))
  return typeof value === "string" ? clean(value) : undefined
}

/**
 * A direct chat is titled by its one sender, and a mail's text opens with its subject: each is said once in a row.
 * The ref, a date and a count are never dropped.
 */
const sayOnce = (parts: (string | undefined)[], text: string | undefined, columns: readonly RowColumn[]) => {
  const seen = new Set<string>()
  const kept = parts.map((part, index) => {
    // A date or a count means something by its place, as a span's first and last day do.
    if (index === 0 || part === undefined || (columns[index]?.as ?? "text") !== "text" || columns[index]?.keep)
      return part
    if (seen.has(part)) return undefined
    seen.add(part)
    return part
  })
  const title = kept.find(
    (part, index) =>
      index > 0 &&
      part !== undefined &&
      fieldsOfColumn(columns[index]?.field ?? []).some((field) => /title|subject/.test(field)) &&
      text?.startsWith(`${part} `),
  )
  return { kept, text: title === undefined ? text : text?.slice(title.length + 1) }
}

// A line that starts with "# " is the answer's own; a row is shifted so that no item can pass for one.
const guarded = (line: string) => (line.startsWith("#") && !/^#[^\s#]/.test(line) ? `\\${line}` : line)

const REF = /^[a-z]+:\S*\/[^/\s]+$/

/** The shared part of the refs up to their last `/`, when every row has one and there is more than one row. */
const sharedPrefix = (refs: readonly (string | undefined)[]): string | undefined => {
  if (refs.length < 2 || !refs.every((ref) => ref !== undefined && REF.test(ref))) return undefined
  const prefixes = new Set(refs.map((ref) => (ref as string).slice(0, (ref as string).lastIndexOf("/") + 1)))
  return prefixes.size === 1 ? [...prefixes][0] : undefined
}

const span = (dates: readonly string[]) => {
  if (!dates.length) return undefined
  const sorted = [...dates].sort()
  const first = sorted[0] as string
  const last = sorted[sorted.length - 1] as string
  return first === last ? first : `${first}…${last}`
}

interface Drawn {
  header: string[]
  lines: string[]
  dates: string[]
}

// A column every row prints the same, a chat's title in a list of its messages, is said once in the header.
const sameEverywhere = (rows: readonly { cells: readonly (Cell | undefined)[] }[], index: number): boolean => {
  const first = rows[0]?.cells[index]?.text
  return first !== undefined && rows.every(({ cells }) => cells[index]?.text === first)
}

const ordered = (dates: readonly string[]) =>
  dates.every((one, at) => at === 0 || one >= (dates[at - 1] as string)) ||
  dates.every((one, at) => at === 0 || one <= (dates[at - 1] as string))

/**
 * The column whose date is said once on a `# YYYY-MM-DD` line above its rows: a list in time order, such as a chat's
 * messages. Only when days hold three rows on average: with fewer, the day lines cost more than they save.
 */
const dayColumn = (rows: readonly { cells: readonly (Cell | undefined)[] }[], shape: RowShape, hoisted: boolean[]) => {
  const index = shape.columns.findIndex((column, at) => column.as === "time" && !hoisted[at])
  if (index < 0) return -1
  const dates = rows.map(({ cells }) => cells[index]?.date)
  if (dates.some((one) => one === undefined)) return -1
  const days = dates as string[]
  return ordered(days) && new Set(days).size * 3 <= days.length ? index : -1
}

const rowsOfItems = (items: readonly unknown[], shape: RowShape, clock: Clock, given: number): Drawn => {
  const chars = given === 0 ? 0 : (shape.chars ?? given)
  const dates: string[] = []
  const rows = items.map((item) => {
    if (!isFields(item)) return { cells: [], text: clean(String(item)) }
    const cells = shape.columns.map((column) => cellOf(item, column, clock))
    for (const cell of cells) if (cell?.date) dates.push(cell.date)
    return { cells, text: textOf(item, shape), item }
  })
  const firstColumn = shape.columns[0]
  const refs = rows.map(({ item }) =>
    item && firstColumn ? (firstSet(item, firstColumn.field) as string | undefined) : undefined,
  )
  const prefix = sharedPrefix(refs.map((ref) => (typeof ref === "string" ? ref : undefined)))
  const hoisted =
    rows.length < 2
      ? []
      : shape.columns.map((column, index) => index > 0 && !column.keep && sameEverywhere(rows, index))
  const named = hoisted.flatMap((hoist, index) => {
    const column = shape.columns[index]
    const item = rows[0]?.item
    if (!hoist || !column || !item) return []
    return [`${sourceOf(item, column) ?? fieldsOfColumn(column.field)[0]}: ${rows[0]?.cells[index]?.text}`]
  })
  const byDay = dayColumn(rows, shape, hoisted)
  let shownDay: string | undefined
  const lines = rows.flatMap(({ cells, text, item }) => {
    const parts = cells.map((cell, index) => (hoisted[index] ? undefined : cell?.text))
    const dayLine: string[] = []
    const cell = cells[byDay]
    if (byDay >= 0 && cell?.date && cell.time) {
      if (cell.date !== shownDay) dayLine.push(`# ${cell.date}`)
      shownDay = cell.date
      parts[byDay] = cell.time
    }
    const shortened = prefix ? clean(prefix) : undefined
    if (shortened && parts[0]?.startsWith(shortened)) parts[0] = `#${parts[0].slice(shortened.length)}`
    const once = sayOnce(parts, text, shape.columns)
    const shown = [...once.kept, once.text === undefined ? undefined : cut(once.text, chars)].filter(
      (part): part is string => part !== undefined && part !== "",
    )
    return [
      ...dayLine,
      guarded(shown.length ? shown.join(" · ") : item ? blockLine(item, chars) : ""),
      ...(item ? underLines(item, shape, clock, chars, shortened, dates) : []),
    ]
  })
  const header = [...(prefix ? [`ref: ${clean(prefix)}<id>`] : []), ...named]
  return { header, lines, dates }
}

/** The entries of an item's `under` list, each an indented line: its columns, then the start of its text. */
const underLines = (
  item: Fields,
  shape: RowShape,
  clock: Clock,
  chars: number,
  prefix: string | undefined,
  dates: string[],
): string[] => {
  const unders = shape.under === undefined ? [] : "field" in shape.under ? [shape.under] : shape.under
  return unders.flatMap((under) => underOf(item, under, clock, chars, prefix, dates))
}

const underOf = (
  item: Fields,
  under: UnderList,
  clock: Clock,
  chars: number,
  prefix: string | undefined,
  dates: string[],
): string[] => {
  const found = at(item, under.field)
  // One record draws as a list of one: a hit's `read` command.
  const list = isFields(found) ? [found] : found
  if (!Array.isArray(list)) return []
  const limit = chars === 0 ? 0 : Math.min(chars, under.chars ?? UNDER_CHARS)
  return list.flatMap((entry) => {
    if (typeof entry === "string") return present(entry) ? [`  ${clean(under.field)}: ${cut(clean(entry), limit)}`] : []
    if (!isFields(entry)) return []
    const parts = under.row.columns.map((column) => cellOf(entry, column, clock))
    for (const cell of parts) if (cell?.date) dates.push(cell.date)
    const texts = parts.map((cell) => cell?.text)
    if (prefix && texts[0]?.startsWith(prefix)) texts[0] = `#${texts[0].slice(prefix.length)}`
    const text = textOf(entry, under.row)
    const shown = [...texts, text === undefined ? undefined : cut(text, limit)].filter(
      (part): part is string => part !== undefined && part !== "",
    )
    return `  ${clean(under.field)}: ${shown.join(" · ")}`
  })
}

const spanOf = (dates: readonly string[], clock: Clock) => {
  const when = span(dates)
  return when ? [when, clock.zone] : []
}

const blockLine = (fields: Fields, chars: number) => blockOf(fields, chars).join("  ")

/** A record as `field: value` lines; a nested record is indented under its field, a list of records counted. */
const blockOf = (fields: Fields, chars: number, indent = "", whole: readonly string[] = []): string[] =>
  Object.entries(fields)
    .filter(([name]) => !(name === "priority" && "priority_label" in fields))
    .filter(([, value]) => present(value) || value === false)
    .flatMap(([name, value]) => {
      const label = `${indent}${clean(name)}:`
      if (isFields(value)) return [label, ...blockOf(value, chars, `${indent}  `)]
      if (Array.isArray(value))
        return value.every((one) => !isFields(one) && !Array.isArray(one))
          ? [`${label} ${cut(clean(value.join(", ")), chars)}`]
          : [`${label} ${value.length} — --json shows them`]
      return [`${label} ${whole.includes(name) ? clean(String(value)) : cut(clean(String(value)), chars)}`]
    })

const footerOf = (body: Body): string[] => {
  const lines: string[] = []
  const steps: readonly NextStep[] = body.next ?? []
  const lineOf = (step: NextStep) => (step.kind === "command" ? (step.line ?? step.command) : undefined)
  if ("items" in body && body.page.has_more) {
    const more = steps.find((step) => step.step === "page.next")
    const line = more?.kind === "command" ? more.line : undefined
    const page = body.page
    lines.push(
      `# more: ${clean(
        line ??
          (page.mode === "cursor" && page.next_cursor
            ? `--cursor ${page.next_cursor}`
            : page.mode === "page" && page.next_page
              ? `--page ${page.next_page}`
              : "change the words"),
      )}`,
    )
  }
  for (const missing of body.missing ?? []) lines.push(`# missing: ${clean(missing.field)}: ${clean(missing.why)}`)
  for (const step of steps) {
    if (step.step === "page.next" && "items" in body) continue
    const line = lineOf(step)
    lines.push(`# next: ${clean(step.why)}${line ? `: ${clean(line)}` : ""}`)
  }
  if (body.meta?.complete === false) {
    const issues = (body.meta.issues ?? []).map((issue) => `${clean(issue.source)}: ${clean(String(issue.code))}`)
    lines.push(`# complete: false${issues.length ? ` (${issues.join(", ")})` : ""}`)
  }
  if (body.meta?.truncated) lines.push("# truncated: true")
  return lines
}

const usableZone = (zone: string | undefined): string | undefined => {
  if (!zone) return undefined
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone })
    return zone
  } catch {
    return undefined
  }
}

/** The whole answer as compact text: header, rows, footer. Pure: no store, no clock. @experimental */
export const compactText = <T>(
  body: Body<T>,
  shape: RowShape,
  options: CompactOptions,
  rowsOf: (entity: string) => RowShape = rowsOfEntity(),
): string => {
  const clock = clockFor(usableZone(body.meta?.timezone) ?? usableZone(options.timezone) ?? "UTC")
  const chars = options.textChars ?? TEXT_CHARS
  let lines: string[] = []
  if ("items" in body) {
    const { header, lines: rows, dates } = rowsOfItems(body.items, shape, clock, chars)
    const head = [...header, ...spanOf(dates, clock)]
    lines = (head.length ? [`# ${head.join(" · ")}`] : []).concat(rows.length ? rows : ["# nothing found"])
  } else if (isFields(body.item)) {
    const sections = shape.sections ?? {}
    const rest = Object.fromEntries(
      Object.entries(body.item).filter(([name]) => !Object.hasOwn(sections, name) && !shape.hidden?.includes(name)),
    )
    const own = shape.oneLine ? rowsOfItems([rest], shape, clock, chars) : undefined
    lines = own ? own.lines.filter((line) => line !== "") : blockOf(rest, chars, "", shape.whole).map(guarded)
    let dates: string[] = own?.dates ?? []
    let drawn: string[] = []
    for (const [name, entity] of Object.entries(sections)) {
      const list = body.item[name]
      if (!Array.isArray(list)) continue
      const { header, lines: rows, dates: more } = rowsOfItems(list, rowsOf(entity), clock, chars)
      dates = dates.concat(more)
      drawn = drawn.concat([`# ${[`${clean(name)}: ${list.length}`, ...header].join(" · ")}`], rows)
    }
    const when = spanOf(dates, clock)
    const head = [...(own?.header ?? []), ...when]
    lines = own
      ? (head.length ? [`# ${head.join(" · ")}`] : []).concat(lines, drawn)
      : lines.concat(when.length ? [`# ${when.join(" · ")}`] : [], drawn)
  } else if (present(body.item)) lines = [guarded(cut(clean(String(body.item)), chars))]
  return lines.concat(footerOf(body as Body)).join("\n")
}
