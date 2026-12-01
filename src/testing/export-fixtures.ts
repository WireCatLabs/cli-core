import { readdirSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import type { ExportFile } from "../domain/imports/files.js"

export const EXPORT_FIXTURES = fileURLToPath(new URL("../../test/fixtures/imports/", import.meta.url))

/** A fixture export folder as the files a caller passes, paths relative to the folder. */
export const exportFolder = (name: string): ExportFile[] =>
  readdirSync(`${EXPORT_FIXTURES}${name}`, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const path = `${entry.parentPath}/${entry.name}`
      return { name: path.slice(`${EXPORT_FIXTURES}${name}/`.length), bytes: new Uint8Array(readFileSync(path)) }
    })
    .sort((a, b) => a.name.localeCompare(b.name))

export const exportFixture = (name: string) => readFileSync(`${EXPORT_FIXTURES}${name}`, "utf8")
