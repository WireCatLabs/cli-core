import { unzipSync } from "fflate"
import { csvRows } from "../records-table.js"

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
}

export const baseName = (name: string) => name.split(/[\\/]/).pop() ?? name

const isZip = (file: ExportFile) =>
  /\.zip$/i.test(file.name) ||
  (file.text === undefined && file.bytes?.[0] === 0x50 && file.bytes[1] === 0x4b && file.bytes[2] === 0x03)

/** The files with each zip opened into the files it holds; a folder inside an archive stays part of the name. */
export const unpacked = (files: ExportFile[]): ExportFile[] =>
  files.flatMap((file) => {
    if (!isZip(file) || file.bytes === undefined) return [file]
    return Object.entries(unzipSync(file.bytes))
      .filter(([name]) => !name.endsWith("/"))
      .map(([name, bytes]) => ({ name, bytes }))
  })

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
