import { CliError } from "@wirecat/cli-base"
import { envelopeOfIcs, type IcsEnvelopeOptions } from "../calendar/index.js"
import { type CallLogOptions, envelopeOfCallLog } from "../domain/imports/calllog.js"
import type { ExportFile, ImportIssue } from "../domain/imports/files.js"
import { envelopeOfGoogleContacts, type GoogleContactsOptions } from "../domain/imports/google-contacts.js"
import { type LinkedinOptions, readLinkedinExport } from "../domain/imports/linkedin.js"
import { envelopeOfStatements, type StatementOptions } from "../domain/imports/statement.js"
import { envelopeOfWhatsapp, type WhatsappOptions } from "../domain/imports/whatsapp.js"
import {
  type EnvelopeOptions,
  type EnvelopeRecord,
  type EnvelopeSource,
  envelopeErrors,
  headerErrors,
  type IngestError,
  jsonLine,
  pointerOf,
  type RecordsEnvelope,
  recordErrors,
} from "../domain/records.js"
import { envelopeOfVcard, type VcardIssue, type VcardOptions } from "../domain/vcard.js"
import {
  type CompleteRun,
  type RecordsRun,
  type RelationshipCounts,
  type RunItem,
  type Sweep,
  waitingPointer,
} from "../store/index.js"
import type { MessageStore } from "../store/store.js"

export type { Sweep, SweptUnit } from "../store/index.js"

export interface IngestOptions {
  /** The account the caller means; the envelope's `source.account` must be this one. */
  account: string
  /** Checks and plans everything, then writes nothing. */
  dryRun?: boolean
  /** Records per transaction, 1000 by default. */
  chunk?: number
  /** Every refusal as it happens, also the ones past the receipt's 1000. It must not use the store (see `RunOptions`). */
  onIssue?: (issue: IngestError) => void
}

export type IngestLinesOptions = IngestOptions

export interface IngestReceipt {
  dryRun: boolean
  source: { provider: string; account: string; batchId: string } | null
  created: number
  updated: number
  unchanged: number
  deleted: number
  refused: number
  /** The proposals this import made or changed, of every type that feeds money; the owner decides them in review. */
  proposed: string[]
  /** Kept, with no entity yet: each named role or field points at a record not imported, or one with no entity. */
  waiting: { key: string; pointer: string; missing: string[] }[]
  /**
   * Changed or deleted at the source after the entity was made from it: the entity was not touched. `reason` and
   * `candidates` say when the change named another entity's identifiers.
   */
  flagged: { key: string; pointer: string; entity: string; reason?: string; candidates?: string[] }[]
  /**
   * A person, organization or project whose identifiers point at more than one entity (`record.ambiguous`), or at one
   * the owner separated from them (`record.separated`): it waits, and the owner says which one it is.
   */
  unmatched: { key: string; pointer: string; reason: string; candidates: string[] }[]
  /**
   * Values that look like an identifier and were kept as data only, never matched: a phone without `+` when the
   * envelope names no `options.phone_region` (`record.phone-region`).
   */
  ignored: { key: string; pointer: string; reason: string }[]
  /**
   * The links this import's account reports from the records' relationships: new, held, back after a withdrawal,
   * withdrawn, waiting for review, and left out because the owner rejected that very relationship. An issue with one
   * is in `errors`, code `relationship.*`.
   */
  relationships: RelationshipCounts
  /**
   * Taken, but not as the source put it: a relationship's word off its role list is kept on a link without a role, as
   * `metadata.source_role` (`relationship.role-unlisted`).
   */
  notices: IngestError[]
  errors: IngestError[]
  /** A list stopped at 1000 entries; the counts are exact. */
  truncated: boolean
  /** A complete import only (`ingestLinkedin`'s `complete`): what no part of the source lists anymore, per part. */
  sweep?: Sweep
}

const emptyReceipt = (dryRun: boolean, errors: IngestError[]): IngestReceipt => ({
  dryRun,
  source: null,
  created: 0,
  updated: 0,
  unchanged: 0,
  deleted: 0,
  refused: 0,
  proposed: [],
  waiting: [],
  flagged: [],
  unmatched: [],
  ignored: [],
  relationships: { added: 0, kept: 0, restored: 0, withdrawn: 0, proposed: 0, skippedOwnerRejected: 0 },
  notices: [],
  errors,
  truncated: false,
})

const receiptOf = (dryRun: boolean, source: EnvelopeSource, run: RecordsRun): IngestReceipt => ({
  dryRun,
  source: { provider: source.provider, account: source.account, batchId: source.batch_id },
  created: run.created,
  updated: run.updated,
  unchanged: run.unchanged,
  deleted: run.deleted,
  refused: run.refused,
  proposed: run.proposed,
  waiting: run.waiting.map(({ index, key, missing }) => ({ key, pointer: waitingPointer(index, missing), missing })),
  flagged: run.flagged.map(({ index, ...flag }) => ({ ...flag, pointer: pointerOf("records", index) })),
  unmatched: run.unmatched.map(({ index, key, reason, candidates }) => ({
    key,
    pointer: pointerOf("records", index, "fields"),
    reason,
    candidates,
  })),
  ignored: run.ignored.map(({ index, key, at, reason }) => ({
    key,
    pointer: pointerOf("records", index, ...at),
    reason,
  })),
  relationships: run.relationships,
  notices: run.notices,
  errors: run.errors,
  truncated: run.truncated,
  ...(run.sweep ? { sweep: run.sweep } : {}),
})

const itemOf = (record: unknown, index: number): RunItem => {
  const errors = recordErrors(record, index)
  return { index, record: record as EnvelopeRecord, ...(errors.length > 0 ? { errors } : {}) }
}

const refusedAll = (dryRun: boolean, errors: IngestError[], onIssue?: (issue: IngestError) => void) => {
  for (const error of errors) onIssue?.(error)
  return emptyReceipt(dryRun, errors)
}

/**
 * Takes a v1 records envelope into the store: checks it, then writes per chunk in one transaction. The same import
 * twice writes nothing new. A record with a lower revision than the stored one is refused, a delete is soft, a
 * reference to a record not yet imported waits for it, and nothing is linked by name: a person, organization or
 * project is linked by an exact strong identifier, or made. What feeds money totals becomes a proposal: an import
 * never writes confirmed money.
 */
export const ingest = (store: Pick<MessageStore, "records">, envelope: unknown, options: IngestOptions) =>
  ingestFrom(store, envelope, options)

/** `ingest`, with the parts of the source each record came from, for a converter that knows them. */
const ingestFrom = async (
  store: Pick<MessageStore, "records">,
  envelope: unknown,
  { account, dryRun = false, chunk = 1000, onIssue }: IngestOptions,
  { unitsOf, complete }: { unitsOf?: Map<string, string[]>; complete?: CompleteRun } = {},
): Promise<IngestReceipt> => {
  const broken = envelopeErrors(envelope, account)
  if (broken.length > 0) return refusedAll(dryRun, broken, onIssue)
  const { source, records, options } = envelope as RecordsEnvelope
  const items = (records as unknown[]).map((record, index) => {
    const item = itemOf(record, index)
    const units = unitsOf?.get(item.record.key)
    return units ? { ...item, units } : item
  })
  return receiptOf(
    dryRun,
    source,
    await store.records.run(source, items, { dryRun, chunk, options, onIssue, ...(complete ? { complete } : {}) }),
  )
}

/**
 * The lines of a file or of stdin, one at a time, never the whole text. JSON Lines is UTF-8, so other bytes are refused
 * at their line, never read with letters replaced; the lines before them were given out already. Give the stream
 * without an encoding: one that decodes for itself has replaced them.
 */
export const jsonlLines = async function* (stream: NodeJS.ReadableStream): AsyncGenerator<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
  let given = 0
  const decoded = (bytes?: Uint8Array) => {
    try {
      return decoder.decode(bytes, { stream: bytes !== undefined })
    } catch {
      throw new CliError(
        "validation_error",
        `the records are not UTF-8 text after line ${given}; what came before may be saved already: save the file as ` +
          "UTF-8 and import it again, which changes nothing twice",
        { reason: "file.encoding-unknown" },
      )
    }
  }
  let rest = ""
  for await (const chunk of stream) {
    const text = typeof chunk === "string" ? chunk : decoded(chunk)
    rest += text
    if (!/[\r\n]/.test(text)) continue
    // A \r at the end may be half of a \r\n whose other half comes with the next chunk.
    const lines = rest.split(/\r\n|\n|\r(?!$)/)
    rest = lines.pop() ?? ""
    for (const line of lines) {
      given += 1
      yield line
    }
  }
  rest = `${rest}${decoded()}`.replace(/\r$/, "")
  if (rest !== "") yield rest
}

/**
 * `ingest` over a JSONL stream: the first non-empty line is the header (`schema_version`, `source`, `options`), each
 * further non-empty line one record. Records are written per chunk as they arrive; a dry run is one transaction
 * rolled back at the end, holding the store's write lock until then.
 */
export const ingestLines = async (
  store: Pick<MessageStore, "records">,
  lines: AsyncIterable<string>,
  { account, dryRun = false, chunk = 1000, onIssue }: IngestOptions,
): Promise<IngestReceipt> => {
  const iterator = lines[Symbol.asyncIterator]()
  let header: unknown = {}
  for (let next = await iterator.next(); !next.done; next = await iterator.next())
    if (next.value.trim() !== "" && next.value !== "﻿") {
      header = jsonLine(next.value)
      break
    }
  const broken = headerErrors(header, account)
  if (broken.length > 0) {
    await iterator.return?.()
    return refusedAll(dryRun, broken, onIssue)
  }
  const { source, options } = header as { source: EnvelopeSource; options?: EnvelopeOptions }
  async function* items(): AsyncIterable<RunItem> {
    let index = 0
    for (let next = await iterator.next(); !next.done; next = await iterator.next()) {
      if (next.value.trim() === "") continue
      yield itemOf(jsonLine(next.value), index)
      index += 1
    }
  }
  return receiptOf(dryRun, source, await store.records.run(source, items(), { dryRun, chunk, options, onIssue }))
}

export interface IngestVcardOptions extends IngestOptions, Omit<VcardOptions, "account"> {}

/**
 * A `.vcf` address book (`isVcard`) through `envelopeOfVcard`, then `ingest`: the receipt, and what the converter kept
 * without matching (a national number with no `region`, a card repeated in the file).
 */
export const ingestVcard = async (
  store: Pick<MessageStore, "records">,
  text: string,
  { provider, batchId, region, ...options }: IngestVcardOptions,
): Promise<IngestReceipt & { vcard: VcardIssue[] }> => {
  const { envelope, issues } = envelopeOfVcard(text, {
    provider,
    account: options.account,
    batchId,
    ...(region === undefined ? {} : { region }),
  })
  return { ...(await ingest(store, envelope, options)), vcard: issues }
}

export interface IngestLinkedinOptions extends IngestOptions, Omit<LinkedinOptions, "account"> {
  /**
   * The files are one whole archive or snapshot, every file read to its end. Each record keeps the files that listed
   * it; one whose every file is here and lists it no more is deleted, and a file not given deletes nothing. A file cut
   * short must not be given as complete: what it no longer lists would go, within the guard (`Sweep`).
   */
  complete?: Omit<CompleteRun, "units" | "unread">
}

/** A LinkedIn archive (its files or the zip, `isLinkedinArchive`) through `envelopeOfLinkedin`, then `ingest`. */
export const ingestLinkedin = async (
  store: Pick<MessageStore, "records">,
  files: ExportFile[],
  { provider, batchId, complete, ...options }: IngestLinkedinOptions,
): Promise<IngestReceipt & { export: ImportIssue[] }> => {
  const { envelope, issues, units } = readLinkedinExport(files, { provider, account: options.account, batchId })
  const receipt = await ingestFrom(store, envelope, options, {
    unitsOf: units.of,
    ...(complete ? { complete: { ...complete, units: units.whole, unread: units.unread } } : {}),
  })
  return { ...receipt, export: issues }
}

export interface IngestGoogleContactsOptions extends IngestOptions, Omit<GoogleContactsOptions, "account"> {}

/** A Google Contacts CSV (`isGoogleContactsCsv`) through `envelopeOfGoogleContacts`, then `ingest`. */
export const ingestGoogleContacts = async (
  store: Pick<MessageStore, "records">,
  text: string,
  { provider, batchId, region, file, ...options }: IngestGoogleContactsOptions,
): Promise<IngestReceipt & { export: ImportIssue[] }> => {
  const { envelope, issues } = envelopeOfGoogleContacts(text, {
    provider,
    account: options.account,
    batchId,
    ...(region === undefined ? {} : { region }),
    ...(file === undefined ? {} : { file }),
  })
  return { ...(await ingest(store, envelope, options)), export: issues }
}

export interface IngestIcsOptions extends IngestOptions, Omit<IcsEnvelopeOptions, "account"> {}

/**
 * `.ics` calendars (one or several files, or a zip of them) through `envelopeOfIcs`, then `ingest`: the receipt, and
 * what the converter left out or read differently (a rule it cannot expand, a time with no zone read as UTC).
 */
export const ingestIcs = async (
  store: Pick<MessageStore, "records">,
  input: string | readonly ExportFile[],
  { provider, batchId, now, ...options }: IngestIcsOptions,
): Promise<IngestReceipt & { export: ImportIssue[] }> => {
  const { envelope, issues } = envelopeOfIcs(input, {
    provider,
    account: options.account,
    batchId,
    ...(now === undefined ? {} : { now }),
  })
  return { ...(await ingest(store, envelope, options)), export: issues }
}

export interface IngestWhatsappOptions extends IngestOptions, Omit<WhatsappOptions, "account"> {}

/**
 * WhatsApp chat exports through `envelopeOfWhatsapp`, then `ingest`: the receipt, what the converter left out (notices,
 * a file whose day and month order it cannot tell) and the zone it read the times in.
 */
export const ingestWhatsapp = async (
  store: Pick<MessageStore, "records">,
  input: string | readonly ExportFile[],
  { provider, batchId, me, dateOrder, timeZone, region, ...options }: IngestWhatsappOptions,
): Promise<IngestReceipt & { export: ImportIssue[]; timeZone: string }> => {
  const {
    envelope,
    issues,
    timeZone: zone,
  } = envelopeOfWhatsapp(input, {
    provider,
    account: options.account,
    batchId,
    ...(me === undefined ? {} : { me }),
    ...(dateOrder === undefined ? {} : { dateOrder }),
    ...(timeZone === undefined ? {} : { timeZone }),
    ...(region === undefined ? {} : { region }),
  })
  return { ...(await ingest(store, envelope, options)), export: issues, timeZone: zone }
}

export interface IngestCallLogOptions extends IngestOptions, Omit<CallLogOptions, "account"> {}

/**
 * A phone's call log (SMS Backup & Restore's calls XML, a call log CSV, or a zip of them) through `envelopeOfCallLog`,
 * then `ingest`: the receipt, what the converter left out, and the zone a CSV's times were read in.
 */
export const ingestCallLog = async (
  store: Pick<MessageStore, "records">,
  input: string | readonly ExportFile[],
  { provider, batchId, dateOrder, timeZone, region, ...options }: IngestCallLogOptions,
): Promise<IngestReceipt & { export: ImportIssue[]; timeZone: string }> => {
  const {
    envelope,
    issues,
    timeZone: zone,
  } = envelopeOfCallLog(input, {
    provider,
    account: options.account,
    batchId,
    ...(dateOrder === undefined ? {} : { dateOrder }),
    ...(timeZone === undefined ? {} : { timeZone }),
    ...(region === undefined ? {} : { region }),
  })
  return { ...(await ingest(store, envelope, options)), export: issues, timeZone: zone }
}

export interface IngestStatementsOptions extends IngestOptions, Omit<StatementOptions, "account"> {}

/**
 * Bank and card statements (OFX, QFX, QBO or CSV, or a zip of them) through `envelopeOfStatements`, then `ingest`:
 * the receipt and what the converter left out. Their transactions wait for the owner's review, as any money does.
 */
export const ingestStatements = async (
  store: Pick<MessageStore, "records">,
  input: string | readonly ExportFile[],
  { provider, batchId, currency, dateOrder, ...options }: IngestStatementsOptions,
): Promise<IngestReceipt & { export: ImportIssue[] }> => {
  const { envelope, issues } = envelopeOfStatements(input, {
    provider,
    account: options.account,
    batchId,
    ...(currency === undefined ? {} : { currency }),
    ...(dateOrder === undefined ? {} : { dateOrder }),
  })
  return { ...(await ingest(store, envelope, options)), export: issues }
}
