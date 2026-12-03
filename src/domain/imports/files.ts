import { unzipSync } from "fflate"
import { csvRows } from "../records-table.js"
import { hashed } from "../vcard.js"

/**
 * One file of an export: a path inside the folder or archive (`Connections.csv`, `Basic_LinkedInDataExport/x.csv`)
 * and its bytes or text. A `.zip` is opened and read as the files it holds.
 * @experimental
 */
export interface ExportFile {
  name: string
  text?: string
  bytes?: Uint8Array
}

/** Something an export holds that was skipped or read otherwise than it says, at its file and line from 1. @experimental */
export interface ImportIssue {
  file: string
  line?: number
  message: string
  /** The export holds a record here that could not be read: that it is missing does not mean it was deleted. */
  unread?: true
}

export const linesOf = (text: string): string[] => text.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/)

/** An external id as written when it fits the store's 512 characters, else its hash: two long ids never become one. */
export const boundedId = (prefix: string, id: string) => (id.length <= 512 ? id : hashed(prefix, [id]))

export const hasExtension = (name: string, extension: string) => name.toLowerCase().endsWith(`.${extension}`)

export const clipped = (value: string, max: number, what: string, report: (message: string) => void) => {
  if (value.length <= max) return value
  report(`${what} is ${value.length} characters long: cut to ${max}`)
  return value.slice(0, max)
}

export const isTimeZone = (zone: string) => {
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone })
    return true
  } catch {
    return false
  }
}

export const baseName = (name: string) => name.split(/[\\/]/).pop() ?? name

const isZip = (file: ExportFile) =>
  /\.zip$/i.test(file.name) ||
  (file.text === undefined && file.bytes?.[0] === 0x50 && file.bytes[1] === 0x4b && file.bytes[2] === 0x03)

/** What an export reader reads: anything else in a zip is listed by name and never inflated. */
const READ = /\.(csv|vcf|ics|txt|json)$/i

/**
 * The files with each zip opened into the files it holds; a folder inside an archive stays part of the name. A file
 * that is not text (`Rich Media/photo.jpg`) keeps only its name; a zip that cannot be read is an issue.
 */
export const unpacked = (files: ExportFile[], issues: ImportIssue[] = []): ExportFile[] =>
  files.flatMap((file) => {
    if (!isZip(file) || file.bytes === undefined) return [file]
    const names: string[] = []
    try {
      const read = unzipSync(file.bytes, {
        filter: ({ name }) => {
          if (!name.endsWith("/")) names.push(name)
          return READ.test(name)
        },
      })
      return names.map((name) => (read[name] === undefined ? { name } : { name, bytes: read[name] }))
    } catch (error) {
      issues.push({
        file: file.name,
        message: `not a zip that can be read (${(error as Error).message}): nothing read`,
        unread: true,
      })
      return []
    }
  })

const encoder = new TextEncoder()

/** The text cut at a line end, where one is near, so that its JSON string takes at most `bytes`. */
export const fitted = (text: string, bytes: number): string => {
  const size = (value: string) => encoder.encode(JSON.stringify(value)).length
  let cut = text
  while (size(cut) > bytes) {
    const end = Math.floor(cut.length * (bytes / size(cut)) * 0.98)
    const line = cut.lastIndexOf("\n", end)
    cut = cut.slice(0, line > end * 0.9 ? line : end)
  }
  return cut
}

const decoder = new TextDecoder("utf-8")

export const textOfFile = (file: ExportFile): string =>
  (file.text ?? decoder.decode(file.bytes ?? new Uint8Array())).replace(/^﻿/, "")

export interface Table {
  /** The header's cells, trimmed and lower-cased. */
  header: string[]
  rows: { cells: string[]; line: number }[]
  /** Reads a row's cell by any of the column names given, case-insensitively; `""` when the file lacks them. */
  cell: (row: { cells: string[] }, ...names: string[]) => string
}

/** A comma-separated file whose header is the first row `isHeader` accepts: rows before it (a preamble) are left out. */
export const tableOf = (text: string, isHeader: (cells: string[]) => boolean): Table | undefined => {
  const all = csvRows(text, ",")
  const at = all.findIndex(({ cells }) => isHeader(cells.map((one) => one.trim().toLowerCase())))
  if (at < 0) return undefined
  const header = (all[at]?.cells ?? []).map((one) => one.trim().toLowerCase())
  return {
    header,
    rows: all.slice(at + 1),
    cell: ({ cells }, ...names) => {
      for (const name of names) {
        const index = header.indexOf(name.toLowerCase())
        if (index >= 0) return (cells[index] ?? "").trim()
      }
      return ""
    },
  }
}

/**
 * The text of each file `keep` takes, a zip's entries named `<zip>/<entry>`; the files it leaves are listed by name.
 */
export const textsOf = (
  input: string | readonly ExportFile[],
  fallback: string,
  keep: (name: string) => boolean,
): { files: { name: string; text: string }[]; others: string[]; issues: ImportIssue[] } => {
  if (typeof input === "string") return { files: [{ name: fallback, text: input }], others: [], issues: [] }
  const files: { name: string; text: string }[] = []
  const others: string[] = []
  const issues: ImportIssue[] = []
  for (const given of input)
    for (const entry of unpacked([given], issues)) {
      const name = entry === given ? given.name : `${given.name}/${entry.name}`
      if (entry.text !== undefined || (entry.bytes !== undefined && keep(entry.name)))
        files.push({ name, text: textOfFile(entry) })
      else others.push(name)
    }
  return { files, others, issues }
}
