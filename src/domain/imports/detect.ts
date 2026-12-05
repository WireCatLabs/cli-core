import { isVcard } from "../vcard.js"
import { isCallLogCsv, isCallLogXml } from "./calllog.js"
import { type ExportFile, hasExtension, textOfFile, unpacked } from "./files.js"
import { isGoogleContactsCsv } from "./google-contacts.js"
import { isLinkedinArchive } from "./linkedin.js"
import { isOfx, isStatementCsv } from "./statement.js"
import { isWhatsappChat } from "./whatsapp.js"

/** @experimental */
export type ExportKind = "linkedin" | "google-contacts" | "vcard" | "ics" | "whatsapp" | "calls" | "statement"

const isCallLog = (text: string) => isCallLogXml(text) || isCallLogCsv(text)
const isStatement = (text: string) => isOfx(text) || isStatementCsv(text)

/** Whether a text is an iCalendar file. @experimental */
export const isIcs = (text: string): boolean => /^\uFEFF?\s*BEGIN:VCALENDAR\b/i.test(text)

const some = (files: ExportFile[], extension: string, test: (text: string) => boolean) =>
  files.some((file) => hasExtension(file.name, extension) && test(textOfFile(file)))

const single = (files: ExportFile[], test: (text: string) => boolean) => {
  const [file] = files
  return files.length === 1 && file !== undefined && test(textOfFile(file))
}

/** First match wins: an archive is told by one of its files, a single file by its own shape. */
const KINDS: { kind: ExportKind; test: (files: ExportFile[]) => boolean }[] = [
  { kind: "linkedin", test: isLinkedinArchive },
  { kind: "google-contacts", test: (files) => single(files, isGoogleContactsCsv) },
  { kind: "vcard", test: (files) => single(files, isVcard) },
  {
    kind: "calls",
    test: (files) => single(files, isCallLog) || some(files, "xml", isCallLogXml) || some(files, "csv", isCallLogCsv),
  },
  {
    kind: "statement",
    test: (files) =>
      single(files, isStatement) ||
      ["ofx", "qfx", "qbo"].some((one) => some(files, one, isOfx)) ||
      some(files, "csv", isStatementCsv),
  },
  { kind: "whatsapp", test: (files) => single(files, isWhatsappChat) || some(files, "txt", isWhatsappChat) },
  { kind: "ics", test: (files) => single(files, isIcs) || some(files, "ics", isIcs) },
]

/**
 * The kind of export the files (or the zip) are, by their names and shape only; `undefined` when none fits.
 * @experimental
 */
export const detectExport = (files: ExportFile[]): ExportKind | undefined => {
  const opened = unpacked(files)
  return KINDS.find(({ test }) => test(opened))?.kind
}
