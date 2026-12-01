import { RECORD_TYPES } from "./record-types.js"
import type { EnvelopeOptions, EnvelopeRecord, EnvelopeSource, IngestError, RecordsEnvelope } from "./records.js"
import { RECORDS_SCHEMA_VERSION } from "./records.js"
import {
  envelopeOfRows,
  recordColumns,
  sheetOf,
  TABLE_RECORD_TYPES,
  type TableEnvelope,
  TableError,
  type TablePlace,
  tableOfRows,
  withPeople,
} from "./records-table.js"

/**
 * One file of a folder: its name (`people.csv`) and its text.
 * @experimental
 */
export interface TableFile {
  name: string
  text: string
}

type Placed = IngestError & { place?: TablePlace }

const ALIASES: Record<string, string> = {
  people: "person",
  contacts: "person",
  contact: "person",
  companies: "organization",
  company: "organization",
  organisations: "organization",
  organisation: "organization",
  orgs: "organization",
  org: "organization",
  meetings: "event",
  meeting: "event",
  notes: "document",
  note: "document",
}

/** Organizations first, then the people who work there, then projects, so a relation across files resolves at once. */
const RANK: Record<string, number> = { organization: 0, person: 1, project: 2 }

const stemOf = (name: string) =>
  (name.split(/[\\/]/).pop() ?? name)
    .replace(/\.[^.]*$/, "")
    .trim()
    .toLowerCase()

const extensionOf = (name: string) => /\.([^./\\]+)$/.exec(name)?.[1]?.toLowerCase() ?? ""

/**
 * The record type a table's file name names: `people.csv`, `contacts.json` → person; `companies.csv` → organization;
 * any type by its own name or plural (`deals.csv`, `invoice.csv`). `undefined` when it names none.
 * @experimental
 */
export const tableTypeOfFile = (name: string): string | undefined => {
  const stem = stemOf(name)
  const type = ALIASES[stem] ?? (stem.endsWith("s") && stem.slice(0, -1) in RECORD_TYPES ? stem.slice(0, -1) : stem)
  return type in RECORD_TYPES ? type : undefined
}

/**
 * Whether a JSON text is rows of a table (an array) rather than an envelope (an object with `records`). Only the
 * first character is read, so a large file is not parsed twice.
 * @experimental
 */
export const isJsonRows = (text: string): boolean => text.replace(/^﻿/, "").trimStart().startsWith("[")

const refused = (message: string, place?: TablePlace): Placed => ({
  pointer: "",
  code: "envelope.invalid",
  message,
  ...(place ? { place } : {}),
})

const cellOf = (value: unknown): string | undefined => {
  if (value === null || value === undefined) return ""
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  if (Array.isArray(value) && value.every((one) => cellOf(one) !== undefined && !Array.isArray(one)))
    return value.map((one) => cellOf(one)).join("|")
  return undefined
}

/**
 * Reads a JSON array of objects, each a row keyed by the type's column names (`recordColumns`), as the CSV table of
 * that type: a list is a cell's `|`-split values. A place's line is the row's place in the array, from 1.
 * @experimental
 */
export const envelopeOfJsonRows = (
  text: string,
  { type, source, options }: { type: string; source: EnvelopeSource; options?: EnvelopeOptions },
): TableEnvelope => {
  if (recordColumns(type).length === 0) return envelopeOfRows([], [], { type, source })
  const { header, rows } = jsonRowsOf(text, type)
  return envelopeOfRows(header, rows, { type, source, ...(options ? { options } : {}) })
}

const jsonRowsOf = (text: string, type: string): { header: string[]; rows: { cells: string[]; line: number }[] } => {
  const columns = new Set(recordColumns(type).map(({ name }) => name))
  let rows: unknown
  try {
    rows = JSON.parse(text.replace(/^﻿/, ""))
  } catch (error) {
    throw new TableError([refused(`the file is not JSON: ${(error as Error).message}`)])
  }
  if (!Array.isArray(rows))
    throw new TableError([
      refused("JSON rows are an array of objects, one a row; an envelope (an object with records) is imported alone"),
    ])
  const header: string[] = rows.length === 0 ? ["external_id"] : []
  const errors: Placed[] = []
  rows.forEach((row, index) => {
    if (row === null || typeof row !== "object" || Array.isArray(row)) {
      errors.push(refused("a row is an object of column names", { line: index + 1 }))
      return
    }
    for (const [key, value] of Object.entries(row)) {
      if (!columns.has(key))
        errors.push(
          refused(`${type} has no column ${key}. Download the ${type} template for the list`, {
            line: index + 1,
            column: key,
          }),
        )
      else if (cellOf(value) === undefined)
        errors.push(refused(`${key} takes a value or a list of values`, { line: index + 1, column: key }))
      else if (!header.includes(key)) header.push(key)
    }
  })
  if (errors.length > 0) throw new TableError(errors)
  return {
    header,
    rows: (rows as Record<string, unknown>[]).map((row, index) => ({
      cells: header.map((key) => cellOf(row[key]) ?? ""),
      line: index + 1,
    })),
  }
}

const withFile = (errors: readonly Placed[], file: string): Placed[] =>
  errors.map((error) => ({ ...error, place: { line: 1, ...error.place, file } }))

/**
 * A folder of tables as one envelope of one account, so one import (or one dry-run `check`) reads every file in one
 * run. Each file's type comes from its name (`tableTypeOfFile`); a `.csv` is a sheet, a `.json` an array of rows.
 * Organizations come first, then people, then projects, then the rest in the order given. Any file that cannot be
 * read, an unknown name among them, refuses the whole folder before anything is written; every refusal names its file.
 * `placeOf` answers a receipt's pointer with the file, line and column.
 * @experimental
 */
export const envelopeOfFolder = (
  files: readonly TableFile[],
  { source, options }: { source: EnvelopeSource; options?: EnvelopeOptions },
): TableEnvelope => {
  if (files.length === 0) throw new TableError([refused("the folder holds no table: give .csv or .json files")])
  const errors: Placed[] = []
  const typed: { file: TableFile; type: string }[] = []
  // A system's hidden files (.DS_Store) sit in any folder a person exported.
  for (const file of files.filter(({ name }) => !(name.split(/[\\/]/).pop() ?? name).startsWith("."))) {
    const type = tableTypeOfFile(file.name)
    const extension = extensionOf(file.name)
    if (extension !== "csv" && extension !== "json")
      errors.push(refused("a folder's table is a .csv or a .json file", { line: 1, file: file.name }))
    else if (type === undefined || !TABLE_RECORD_TYPES.includes(type))
      errors.push({
        pointer: "",
        code: "record.type",
        message:
          `${file.name} names no table: name it after one of ${TABLE_RECORD_TYPES.join(", ")} ` +
          "(or people, contacts, companies, orgs, meetings, notes)",
        place: { line: 1, file: file.name },
      })
    else typed.push({ file, type })
  }
  if (errors.length > 0) throw new TableError(errors)
  const ordered = typed
    .map((one, index) => ({ ...one, index }))
    .sort((a, b) => (RANK[a.type] ?? 3) - (RANK[b.type] ?? 3) || a.index - b.index)
  const parts: { name: string; read: TableEnvelope; offset: number }[] = []
  const records: EnvelopeRecord[] = []
  for (const { file, type } of ordered) {
    try {
      const { header, rows } = extensionOf(file.name) === "json" ? jsonRowsOf(file.text, type) : sheetOf(file.text)
      const read = tableOfRows(header, rows, { type, source })
      parts.push({ name: file.name, read, offset: records.length })
      for (const record of read.envelope.records) records.push(record)
    } catch (error) {
      if (!(error instanceof TableError)) throw error
      for (const one of withFile(error.errors, file.name)) errors.push(one)
    }
  }
  if (errors.length > 0) throw new TableError(errors)
  const envelope: RecordsEnvelope = {
    schema_version: RECORDS_SCHEMA_VERSION,
    source,
    ...(options ? { options } : {}),
    records,
  }
  return withPeople(
    {
      envelope,
      placeOf(pointer) {
        const at = /^\/records\/(\d+)(.*)$/.exec(pointer)
        if (!at) return undefined
        const index = Number(at[1])
        const part = parts.findLast(({ offset }) => offset <= index)
        if (!part) return undefined
        const place = part.read.placeOf(`/records/${index - part.offset}${at[2]}`)
        return place ? { ...place, file: part.name } : undefined
      },
    },
    options,
  )
}
