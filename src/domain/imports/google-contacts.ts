import type { PhoneCountry } from "../phones.js"
import { isImportedProvider } from "../providers.js"
import type { EnvelopeRecord, RecordRelation, RecordsEnvelope } from "../records.js"
import { e164, hashed, organizationId } from "../vcard.js"
import { fitted, type ImportIssue, tableOf } from "./files.js"

/** @experimental */
export interface GoogleContactsOptions {
  provider: string
  account: string
  batchId: string
  /** The country a number without `+` is read in. Left out, such a number is kept as text and reported. */
  region?: PhoneCountry
  /** The file's name, for the issues; `contacts.csv` when left out. */
  file?: string
}

const NOTE_BYTES = 32_768
const NUMBERED_VALUE = /^(e-mail|phone) \d+ - value$/

/** The current export (`First Name`, `Organization Name`) and the older one (`Given Name`, `Organization 1 - Name`). */
const isHeader = (cells: string[]) =>
  cells.some((one) => NUMBERED_VALUE.test(one)) ||
  (cells.includes("given name") && cells.includes("family name")) ||
  (cells.includes("first name") && cells.includes("last name") && cells.includes("organization name"))

/**
 * Whether a file is a Google Contacts CSV export (contacts.google.com, "Google CSV"), current or older.
 * @experimental
 */
export const isGoogleContactsCsv = (text: string): boolean => {
  const firstLine = text.replace(/^﻿/, "").split(/\r?\n/, 1)[0] ?? ""
  return tableOf(firstLine, isHeader) !== undefined
}

/** Google writes several values of one cell joined by ` ::: `. */
const items = (value: string) =>
  value
    .split(" ::: ")
    .map((one) => one.trim())
    .filter(Boolean)

/**
 * A Google Contacts CSV as a records envelope, as `envelopeOfVcard` reads a card: one person per row with its
 * addresses and numbers, an organization per company name the person is a member of with the title as position, and
 * the notes as a document about the person under an import-only provider.
 * @experimental
 */
export const envelopeOfGoogleContacts = (
  text: string,
  { provider, account, batchId, region: given, file = "contacts.csv" }: GoogleContactsOptions,
): { envelope: RecordsEnvelope; issues: ImportIssue[] } => {
  const region = given?.toLowerCase() as PhoneCountry | undefined
  const issues: ImportIssue[] = []
  const people: EnvelopeRecord[] = []
  const notes: EnvelopeRecord[] = []
  const organizations = new Map<string, EnvelopeRecord>()
  const seen = new Set<string>()
  const table = tableOf(text.replace(/^﻿/, ""), isHeader)
  if (!table) {
    issues.push({ file, line: 1, message: "no Google Contacts header (E-mail 1 - Value, Given Name, …): nothing read" })
    return { envelope: { schema_version: 1, source: { provider, account, batch_id: batchId }, records: [] }, issues }
  }
  const { header, cell } = table
  const columns = (pattern: RegExp) => header.filter((one) => pattern.test(one))
  const all = (row: { cells: string[] }, pattern: RegExp) => columns(pattern).flatMap((one) => items(cell(row, one)))
  for (const row of table.rows) {
    const report = (message: string) => issues.push({ file, line: row.line, message })
    const name =
      cell(row, "name") ||
      [
        cell(row, "first name", "given name"),
        cell(row, "middle name", "additional name"),
        cell(row, "last name", "family name"),
      ]
        .filter(Boolean)
        .join(" ") ||
      cell(row, "nickname") ||
      cell(row, "file as") ||
      undefined
    const emails = [...new Set(all(row, /^e-mail \d+ - value$/).map((one) => one.toLowerCase()))]
    const phones: string[] = []
    const unread: string[] = []
    for (const typed of all(row, /^phone \d+ - value$/)) {
      const value = e164(typed, region)
      if (value === undefined) {
        unread.push(typed)
        report(
          `${typed} has no country code${region === undefined ? " and no region was given" : ` in ${region}`}: kept, not matched`,
        )
      } else if (!phones.includes(value)) phones.push(value)
    }
    if (name === undefined && emails.length === 0 && phones.length === 0 && unread.length === 0) {
      report("a contact with no name, number or address: left out")
      continue
    }
    // The numbers as typed, digits only: an id read through `region` would change with it.
    const digits = all(row, /^phone \d+ - value$/).map((one) => one.replace(/\D/g, ""))
    const externalId = hashed("google:", [name ?? "", ...digits.sort(), ...[...emails].sort()])
    if (seen.has(externalId)) {
      report(`the same name, numbers and addresses as an earlier row: left out`)
      continue
    }
    seen.add(externalId)
    const companies = [...new Set([...items(cell(row, "organization name")), ...all(row, /^organization \d+ - name$/)])]
    const title = items(cell(row, "organization title"))[0] ?? all(row, /^organization \d+ - title$/)[0]
    const fullNote = cell(row, "notes")
    // The whole note goes into its document; the person's own fields take at most 64 KiB.
    const note = fitted(fullNote, NOTE_BYTES)
    if (note.length < fullNote.length) report("Notes is too long for the person: cut there, whole in its document")
    const relations: RecordRelation[] = companies.map((company) => {
      const id = organizationId(company)
      if (!organizations.has(id))
        organizations.set(id, {
          key: id,
          type: "organization",
          external_id: id,
          operation: "upsert",
          fields: { name: company },
        })
      return { role: "member-of", type: "organization", external_id: id }
    })
    const kept = (field: string, values: string[]) => (values.length ? { [field]: values } : {})
    people.push({
      key: `person:${externalId}`,
      type: "person",
      external_id: externalId,
      operation: "upsert",
      fields: {
        ...(name === undefined ? {} : { name }),
        ...kept("phone", phones),
        ...kept("email", emails),
        ...kept("phone_unread", unread),
        ...(companies[0] ? { organization: companies[0] } : {}),
        ...(title ? { title, position: title } : {}),
        ...(note ? { note } : {}),
        ...kept("address", all(row, /^address \d+ - formatted$/)),
        ...kept("website", all(row, /^website \d+ - value$/)),
        ...kept(
          "labels",
          [...items(cell(row, "labels")), ...items(cell(row, "group membership"))].filter(
            (one) => one !== "* myContacts",
          ),
        ),
        ...(cell(row, "birthday") ? { birthday: cell(row, "birthday") } : {}),
      },
      ...(relations.length ? { relations } : {}),
    })
    if (fullNote && isImportedProvider(provider))
      notes.push({
        key: `note:${externalId}`,
        type: "document",
        external_id: `note:${externalId}`,
        operation: "upsert",
        fields: { title: name ?? emails[0] ?? externalId, text: fullNote },
        relations: [{ role: "about", type: "person", external_id: externalId }],
      })
  }
  return {
    envelope: {
      schema_version: 1,
      source: { provider, account, batch_id: batchId },
      ...(region === undefined ? {} : { options: { phone_region: region } }),
      records: [...organizations.values(), ...people, ...notes],
    },
    issues,
  }
}
