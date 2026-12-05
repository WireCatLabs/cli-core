import { profileUrlOf } from "../profile-url.js"
import type { EnvelopeRecord, RecordRelation, RecordsEnvelope } from "../records.js"
import { plainCsvCell } from "../records-table.js"
import { foldedName, hashed, organizationId } from "../vcard.js"
import { baseName, clipped, type ExportFile, fitted, type ImportIssue, tableOf, textOfFile, unpacked } from "./files.js"

/** @experimental */
export interface LinkedinOptions {
  provider: string
  account: string
  batchId: string
}

/** The archive's files `envelopeOfLinkedin` maps, by the snapshot domain that holds the same rows. */
const FILES = {
  CONNECTIONS: "Connections.csv",
  INBOX: "messages.csv",
  PROFILE: "Profile.csv",
  INVITATIONS: "Invitations.csv",
} as const

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]
const NAME_MAX = 200
const SUBJECT_MAX = 500
const BODY_MAX = 20_000
// The store takes a document's fields up to 1 MiB of JSON; the rest is room for the title.
const DOCUMENT_BYTES = 1_040_000
// The document type's own limit on `text` (record-types.ts): plain ASCII fits the bytes above and still exceeds it.
const DOCUMENT_CHARACTERS = 1_000_000

const toCharacters = (text: string, most: number): string => {
  if (text.length <= most) return text
  const line = text.lastIndexOf("\n", most)
  return text.slice(0, line > 0 ? line : most)
}

const isConnectionsHeader = (cells: string[]) =>
  cells.includes("first name") && cells.includes("last name") && cells.includes("url")

const fileNamed = (files: ExportFile[], name: string) =>
  files.find((file) => baseName(file.name).toLowerCase() === name.toLowerCase())

/**
 * Whether the files are a LinkedIn "Download your data" archive: a `Connections.csv` with LinkedIn's header, after
 * its `Notes:` preamble or without one.
 * @experimental
 */
export const isLinkedinArchive = (files: ExportFile[]): boolean => {
  const connections = fileNamed(unpacked(files), FILES.CONNECTIONS)
  return connections !== undefined && tableOf(textOfFile(connections), isConnectionsHeader) !== undefined
}

/**
 * One page of LinkedIn's member snapshot (`memberSnapshotData`'s `elements`): a domain and its rows, keyed by the
 * archive's column names.
 * @experimental
 */
export interface LinkedinSnapshotPage {
  snapshotDomain: string
  snapshotData: readonly Readonly<Record<string, string | undefined>>[]
}

/**
 * Snapshot pages as the archive's files, for `envelopeOfLinkedin`: a domain's pages make one file, its rows in page
 * order under the union of their keys. The text is plain RFC 4180, with no spreadsheet guard: a guard would change
 * message bodies and the ids made from them. A domain the archive has no file for is `<DOMAIN>.csv`, a slash in it
 * made `_` so it names no folder, and `snapshot-<DOMAIN>.csv` where that name would read as a mapped file; one with
 * no rows makes no file. Such a file is a document `file:<DOMAIN>.csv`, while the archive names its document by its
 * own path, so importing both the archive and the snapshot into one account keeps that table twice.
 * @experimental
 */
export const linkedinSnapshotFiles = (pages: readonly LinkedinSnapshotPage[]): ExportFile[] => {
  const domains = [...new Set(pages.map(({ snapshotDomain }) => snapshotDomain))]
  return domains.flatMap((domain) => {
    const rows = pages
      .filter(({ snapshotDomain }) => snapshotDomain === domain)
      .flatMap(({ snapshotData }) => snapshotData)
    const header = [...new Set(rows.flatMap((row) => Object.keys(row)))]
    if (header.length === 0) return []
    const line = (cells: string[]) => cells.map((cell) => plainCsvCell(cell, ",")).join(",")
    const cellOf = (row: (typeof rows)[number], key: string) => (Object.hasOwn(row, key) ? String(row[key] ?? "") : "")
    const text = [line(header), ...rows.map((row) => line(header.map((key) => cellOf(row, key))))].join("\r\n")
    return [{ name: snapshotFileName(domain), text: `${text}\r\n` }]
  })
}

const MAPPED = new Set(Object.values(FILES).map((name) => name.toLowerCase()))

const snapshotFileName = (domain: string): string => {
  if (Object.hasOwn(FILES, domain)) return FILES[domain as keyof typeof FILES]
  const name = `${domain.replace(/[\\/]/g, "_")}.csv`
  // envelopeOfLinkedin finds its files by name in any letter case: `messages` would read as INBOX.
  return MAPPED.has(name.toLowerCase()) ? `snapshot-${name}` : name
}

const pad = (value: string | number) => String(value).padStart(2, "0")

/** `2026-11-20 09:00:00 UTC` (messages) or `11/20/26, 9:00 AM` (invitations, US order), read as UTC. */
export const instantOf = (raw: string): string | undefined => {
  const value = raw.replace(/[  ]/g, " ").trim()
  const plain = /^(\d{4}-\d{2}-\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?\s*(?:UTC|GMT|Z)?$/i.exec(value)
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AP]M)?$/i.exec(value)
  let iso: string | undefined
  if (plain) iso = `${plain[1]}T${pad(plain[2] ?? 0)}:${plain[3]}:${plain[4] ?? "00"}Z`
  else if (us) {
    const year = (us[3] ?? "").length === 2 ? `20${us[3]}` : us[3]
    let hour = Number(us[4])
    const half = us[7]?.toUpperCase()
    if (half === "PM" && hour < 12) hour += 12
    if (half === "AM" && hour === 12) hour = 0
    iso = `${year}-${pad(us[1] ?? 0)}-${pad(us[2] ?? 0)}T${pad(hour)}:${us[5]}:${us[6] ?? "00"}Z`
  } else if (/^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:?\d{2})$/i.test(value)) iso = value
  if (iso === undefined || Number.isNaN(Date.parse(iso))) return undefined
  // A date past the month's end (`02/30/26`) would roll over into the next month.
  return iso.endsWith("Z") && new Date(iso).toISOString().slice(0, 19) !== iso.slice(0, 19) ? undefined : iso
}

/** `01 Dec 2026` as `2026-12-01`; any other spelling is kept as written. */
const dayOf = (raw: string): string => {
  const match = /^(\d{1,2})\s+([A-Za-z]{3})[A-Za-z]*\.?\s+(\d{4})$/.exec(raw.trim())
  const month = match ? MONTHS.indexOf((match[2] ?? "").toLowerCase()) : -1
  return match && month >= 0 ? `${match[3]}-${pad(month + 1)}-${pad(match[1] ?? 0)}` : raw.trim()
}

interface Person {
  url: string
  units: Set<string>
  name?: string
  email?: string
  company?: string
  position?: string
  connectedOn?: string
}

const urlsOf = (raw: string) =>
  raw
    .split(/[,;\s]+/)
    .map((one) => one.trim())
    .filter(Boolean)

/**
 * A LinkedIn archive (its files, or the zip) as a records envelope: connections as people by their profile page,
 * their companies as organizations they are members of, `messages.csv` and invitations with a note as messages of kind
 * `linkedin`, and every other table as a document, so search still reads it. The owner is found from `Profile.csv`'s
 * name and the invitations they sent; without either every message is read as incoming, and an issue says so.
 * @experimental
 */
export const envelopeOfLinkedin = (
  given: ExportFile[],
  options: LinkedinOptions,
): { envelope: RecordsEnvelope; issues: ImportIssue[] } => {
  const { envelope, issues } = readLinkedinExport(given, options)
  return { envelope, issues }
}

/** What a complete import needs beside the envelope: the files each record came from, and how each file was read. */
export interface LinkedinUnits {
  /** The files each record came from, by the record's key. */
  of: Map<string, string[]>
  /** The files read to their end with every row read. */
  whole: string[]
  /** The files read with rows that could not be read: what they no longer list may only be unread. */
  unread: string[]
}

export const readLinkedinExport = (
  given: ExportFile[],
  { provider, account, batchId }: LinkedinOptions,
): { envelope: RecordsEnvelope; issues: ImportIssue[]; units: LinkedinUnits } => {
  const issues: ImportIssue[] = []
  const unreadFiles = new Set<string>()
  const opened = unpacked(given, issues)
  // An archive's files sit in a top folder named after the export day: ids leave it out, so a re-export is the same.
  const root = fileNamed(opened, FILES.CONNECTIONS)?.name.replace(/[^\\/]*$/, "") ?? ""
  const files = opened.map((file) =>
    root && file.name.startsWith(root) ? { ...file, name: file.name.slice(root.length) } : file,
  )
  const people = new Map<string, Person>()
  const organizations = new Map<string, EnvelopeRecord>()
  const messages: EnvelopeRecord[] = []
  const messageUnits = new Map<string, string>()
  const documents: EnvelopeRecord[] = []
  const used = new Set<ExportFile>()

  const table = (name: string, isHeader: (cells: string[]) => boolean, needs: string, mapped = true) => {
    const file = fileNamed(files, name)
    if (!file) return undefined
    const read = tableOf(textOfFile(file), isHeader)
    if (!read) {
      issues.push({ file: file.name, message: `no header with ${needs}: kept as a document` })
      if (mapped) unreadFiles.add(file.name)
      return undefined
    }
    if (mapped) used.add(file)
    const report = (line: number | undefined, message: string) =>
      issues.push({ file: file.name, ...(line === undefined ? {} : { line }), message })
    // A row that once made a record and no longer reads must not look like a record deleted at LinkedIn.
    const unread = (line: number, message: string) => {
      unreadFiles.add(file.name)
      report(line, message)
    }
    return { file: file.name, report, unread, ...read }
  }

  const meet = (url: string, name: string | undefined, unit: string) => {
    const known = people.get(url)
    if (!known) people.set(url, { url, units: new Set([unit]), ...(name ? { name } : {}) })
    else {
      known.units.add(unit)
      if (!known.name && name) known.name = name
    }
  }

  const connections = table(FILES.CONNECTIONS, isConnectionsHeader, "First Name, Last Name and URL")
  if (connections && !["email address", "company", "position"].some((one) => connections.header.includes(one)))
    connections.report(
      undefined,
      "no Email Address, Company or Position (LinkedIn's form from 2026-12-20): imported into the account of an " +
        "earlier export, these people lose their company there",
    )
  if (connections)
    for (const row of connections.rows) {
      const { cell, report } = connections
      const name = [cell(row, "first name"), cell(row, "last name")].filter(Boolean).join(" ")
      const email = cell(row, "email address", "email").toLowerCase()
      const company = cell(row, "company")
      const position = cell(row, "position")
      const connectedOn = cell(row, "connected on")
      const raw = cell(row, "url")
      const url = profileUrlOf(raw)
      if (url === undefined) {
        if (!name && !email) {
          report(row.line, "a connection with no name, address or profile page: left out")
          continue
        }
        const id = hashed("linkedin:", [foldedName(name), email])
        if (people.has(id)) {
          report(row.line, `${name || email} is a connection twice, with no profile page: the first row is kept`)
          continue
        }
        report(
          row.line,
          `${name || email} has no profile page${raw ? ` (${raw} is none)` : ""}: kept, ` +
            (email ? "matched by address only" : "matched by nothing"),
        )
      }
      const key = url ?? hashed("linkedin:", [foldedName(name), email])
      if (url !== undefined && people.has(url)) {
        report(row.line, `${url} is a connection twice: the first row is kept`)
        continue
      }
      people.set(key, {
        url: key,
        units: new Set([connections.file]),
        ...(name ? { name } : {}),
        ...(email ? { email } : {}),
        ...(company ? { company } : {}),
        ...(position ? { position } : {}),
        ...(connectedOn ? { connectedOn } : {}),
      })
    }

  const profile = table(
    FILES.PROFILE,
    (cells) => cells.includes("first name") && cells.includes("last name"),
    "First Name and Last Name",
    false,
  )
  const ownerRow = profile?.rows[0]
  const ownerName = ownerRow
    ? foldedName([profile?.cell(ownerRow, "first name"), profile?.cell(ownerRow, "last name")].join(" "))
    : ""
  const owner = new Set<string>()
  const connected = new Set(people.keys())

  const invitations = table(
    FILES.INVITATIONS,
    (cells) => cells.includes("from") && cells.includes("to") && cells.includes("sent at"),
    "From, To and Sent At",
  )
  const invited = (row: { cells: string[] }) => {
    const cell = invitations?.cell ?? (() => "")
    return {
      direction: cell(row, "direction").toUpperCase(),
      inviter: profileUrlOf(cell(row, "inviterprofileurl", "inviter profile url")),
      invitee: profileUrlOf(cell(row, "inviteeprofileurl", "invitee profile url")),
    }
  }
  for (const row of invitations?.rows ?? []) {
    const { direction, inviter, invitee } = invited(row)
    if (direction === "OUTGOING" && inviter) owner.add(inviter)
    if (direction === "INCOMING" && invitee) owner.add(invitee)
  }

  const messageFile = table(
    FILES.INBOX,
    (cells) => cells.includes("conversation id") && cells.includes("date"),
    "CONVERSATION ID and DATE",
  )
  // By name only when no invitation tells, never a connection's page: a namesake connection is somebody else.
  if (owner.size === 0 && ownerName && messageFile) {
    const named = new Set<string>()
    for (const row of messageFile.rows) {
      const url = profileUrlOf(messageFile.cell(row, "sender profile url"))
      if (url && !connected.has(url) && foldedName(messageFile.cell(row, "from")) === ownerName) named.add(url)
    }
    if (named.size === 1) for (const url of named) owner.add(url)
    else if (named.size > 1)
      messageFile.report(
        undefined,
        `${named.size} profile pages send as the owner's name ${ownerName} and none is told by an invitation: none is taken`,
      )
  }
  if (owner.size === 0 && (messageFile?.rows.length || invitations?.rows.length))
    issues.push({
      file: messageFile?.file ?? invitations?.file ?? FILES.PROFILE,
      message:
        "the owner's profile page was not found (no name in Profile.csv that sent a message, no sent invitation): " +
        "every message is read as incoming, the owner's own as from a person",
    })
  for (const url of owner) people.delete(url)

  const ids = new Map<string, number>()
  const uniqueId = (prefix: string, parts: string[]) => {
    const base = hashed(prefix, parts)
    const seen = ids.get(base) ?? 0
    ids.set(base, seen + 1)
    return seen === 0 ? base : `${base}:${seen}`
  }
  const relationsOf = (sender: string | undefined, recipients: string[]): RecordRelation[] => [
    ...(sender ? [{ role: "sender", type: "person", external_id: sender }] : []),
    ...[...new Set(recipients)]
      .filter((one) => one !== sender && !owner.has(one))
      .map((one) => ({ role: "recipients", type: "person", external_id: one })),
  ]

  if (messageFile)
    for (const row of messageFile.rows) {
      const { cell } = messageFile
      const report = (message: string) => messageFile?.report(row.line, message)
      const thread = cell(row, "conversation id")
      const sentAt = instantOf(cell(row, "date"))
      if (/^(yes|true)$/i.test(cell(row, "is message draft"))) {
        report("a draft, never sent: left out")
        continue
      }
      if (!thread) {
        messageFile.unread(row.line, "a message with no CONVERSATION ID: left out")
        continue
      }
      if (sentAt === undefined) {
        messageFile.unread(row.line, `the DATE ${cell(row, "date") || "(empty)"} is not a time: left out`)
        continue
      }
      const from = cell(row, "from")
      const rawSender = cell(row, "sender profile url")
      const sender = profileUrlOf(rawSender)
      const out = sender !== undefined && owner.has(sender)
      if (sender === undefined)
        report(
          `${from || "the sender"} has no profile page${rawSender ? ` (${rawSender})` : ""}: kept without a sender`,
        )
      else if (!out) meet(sender, from || undefined, messageFile.file)
      const rawUrls = urlsOf(cell(row, "recipient profile urls", "recipient profile url"))
      const names = cell(row, "to")
        .split(",")
        .map((one) => one.trim())
      const recipients: string[] = []
      for (const [index, raw] of rawUrls.entries()) {
        const url = profileUrlOf(raw)
        if (url === undefined) {
          report(`the recipient ${raw} is no profile page: left out of the recipients`)
          continue
        }
        recipients.push(url)
        if (!owner.has(url))
          meet(url, names.length === rawUrls.length ? names[index] || undefined : undefined, messageFile.file)
      }
      const title = cell(row, "conversation title")
      const subject = cell(row, "subject")
      const body = cell(row, "content")
      const attachments = cell(row, "attachments")
      const id = uniqueId("linkedin-message:", [thread, sentAt, sender ?? from, subject, body])
      messageUnits.set(`message:${id}`, messageFile.file)
      messages.push({
        key: `message:${id}`,
        type: "message",
        external_id: id,
        operation: "upsert",
        fields: {
          kind: "linkedin",
          direction: out ? "out" : "in",
          thread,
          ...(title ? { name: clipped(title, NAME_MAX, "CONVERSATION TITLE", report) } : {}),
          ...(subject ? { subject: clipped(subject, SUBJECT_MAX, "SUBJECT", report) } : {}),
          body: clipped(body, BODY_MAX, "CONTENT", report),
          sent_at: sentAt,
          ...(sender === undefined && from ? { from } : {}),
          ...(cell(row, "folder") ? { folder: cell(row, "folder") } : {}),
          ...(attachments ? { attachments } : {}),
        },
        relations: relationsOf(out ? undefined : sender, recipients),
      })
    }

  if (invitations)
    for (const row of invitations.rows) {
      const { cell } = invitations
      const report = (message: string) => invitations?.report(row.line, message)
      const note = cell(row, "message")
      if (!note) {
        report("an invitation with no message: no record")
        continue
      }
      const { direction, inviter, invitee } = invited(row)
      const out = direction === "OUTGOING" || (direction === "" && inviter !== undefined && owner.has(inviter))
      const other = out ? invitee : inviter
      const sentAt = instantOf(cell(row, "sent at"))
      if (other === undefined) {
        report(`the ${out ? "invitee" : "inviter"} has no profile page: left out`)
        continue
      }
      if (sentAt === undefined) {
        invitations.unread(row.line, `Sent At ${cell(row, "sent at") || "(empty)"} is not a time: left out`)
        continue
      }
      meet(other, cell(row, out ? "to" : "from") || undefined, invitations.file)
      const id = uniqueId("linkedin-invitation:", [inviter ?? "", invitee ?? "", sentAt, note])
      messageUnits.set(`message:${id}`, invitations.file)
      messages.push({
        key: `message:${id}`,
        type: "message",
        external_id: id,
        operation: "upsert",
        fields: {
          kind: "linkedin",
          direction: out ? "out" : "in",
          thread: `invitation:${other}`,
          subject: "Invitation",
          body: clipped(note, BODY_MAX, "Message", report),
          sent_at: sentAt,
        },
        relations: relationsOf(out ? undefined : other, out ? [other] : []),
      })
    }

  const unread = new Map<string, number>()
  for (const file of files) {
    if (used.has(file)) continue
    if (!/\.csv$/i.test(file.name)) {
      const folder = file.name.includes("/") ? file.name.replace(/\/[^/]*$/, "") : file.name
      unread.set(folder, (unread.get(folder) ?? 0) + 1)
      continue
    }
    const whole = textOfFile(file)
    const text = fitted(toCharacters(whole, DOCUMENT_CHARACTERS), DOCUMENT_BYTES)
    if (text.length < whole.length)
      issues.push({ file: file.name, message: "larger than a document takes: the rest is not searchable" })
    documents.push({
      key: `document:${file.name}`,
      type: "document",
      external_id: `file:${file.name}`,
      operation: "upsert",
      fields: { title: file.name, text },
    })
  }

  for (const [folder, count] of unread)
    issues.push({
      file: folder,
      message: count === 1 ? "not a table: not read" : `${count} files that are not tables: not read`,
    })

  const persons = [...people.values()].map((person): EnvelopeRecord => {
    let relations: RecordRelation[] = []
    if (person.company) {
      const id = organizationId(person.company)
      if (!organizations.has(id))
        organizations.set(id, {
          key: id,
          type: "organization",
          external_id: id,
          operation: "upsert",
          fields: { name: person.company },
        })
      relations = [{ role: "member-of", type: "organization", external_id: id }]
    }
    const isPage = person.url.startsWith("https://")
    return {
      key: `person:${person.url}`,
      type: "person",
      external_id: person.url,
      operation: "upsert",
      fields: {
        ...(person.name ? { name: person.name } : {}),
        ...(isPage ? { profile_url: person.url } : {}),
        ...(person.email ? { email: person.email } : {}),
        ...(person.company ? { organization: person.company } : {}),
        ...(person.position ? { position: person.position } : {}),
        ...(person.connectedOn ? { connected_on: dayOf(person.connectedOn) } : {}),
      },
      ...(relations.length ? { relations } : {}),
    }
  })
  const of = new Map<string, string[]>()
  // A company comes only from Connections.csv: a person met in a message has none.
  for (const key of organizations.keys()) if (connections) of.set(key, [connections.file])
  for (const person of people.values()) of.set(`person:${person.url}`, [...person.units])
  for (const [key, unit] of messageUnits) of.set(key, [unit])
  for (const document of documents) of.set(document.key, [String(document.fields?.title)])
  const read = [...[...used].map((file) => file.name), ...documents.map((document) => String(document.fields?.title))]
  return {
    envelope: {
      schema_version: 1,
      source: { provider, account, batch_id: batchId },
      records: [...organizations.values(), ...persons, ...messages, ...documents],
    },
    issues,
    units: {
      of,
      whole: read.filter((unit) => !unreadFiles.has(unit)),
      unread: read.filter((unit) => unreadFiles.has(unit)),
    },
  }
}
