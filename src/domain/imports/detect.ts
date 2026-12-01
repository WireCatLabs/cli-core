import { isVcard } from "../vcard.js"
import { type ExportFile, textOfFile, unpacked } from "./files.js"
import { isGoogleContactsCsv } from "./google-contacts.js"
import { isLinkedinArchive } from "./linkedin.js"

/** @experimental */
export type ExportKind = "linkedin" | "google-contacts" | "vcard"

const single = (files: ExportFile[], test: (text: string) => boolean) => {
  const [file] = files
  return files.length === 1 && file !== undefined && test(textOfFile(file))
}

/** First match wins: an archive is told by one of its files, a single file by its own shape. */
const KINDS: { kind: ExportKind; test: (files: ExportFile[]) => boolean }[] = [
  { kind: "linkedin", test: isLinkedinArchive },
  { kind: "google-contacts", test: (files) => single(files, isGoogleContactsCsv) },
  { kind: "vcard", test: (files) => single(files, isVcard) },
]

/**
 * The kind of export the files (or the zip) are, by their names and shape only; `undefined` when none fits.
 * @experimental
 */
export const detectExport = (files: ExportFile[]): ExportKind | undefined => {
  const opened = unpacked(files)
  return KINDS.find(({ test }) => test(opened))?.kind
}
