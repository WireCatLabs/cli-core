import { sep } from "node:path"
import { wordStart } from "../../search/stem.js"
import type { CacheDatabase } from "../driver.js"
import { fold, normalize } from "../normalize.js"
import type { AccountKey } from "../types.js"
import { accountPk, findAccountPk } from "./accounts.js"
import type { CopyViewer } from "./copy-viewer.js"
import { type CrmFileLimits, crmFileLimits } from "./crm-settings.js"
import type { StoreContext } from "./open.js"
import { respelledWords } from "./respelled-query.js"
import { pageOfRows } from "./rows-page.js"
import { write } from "./transaction.js"
import { SOURCE_WORDS } from "./words.js"

/** A downloaded file of a CRM record as the store keeps it: never a download link. */
export interface CrmFileRow {
  /** `<owner kind>:<owner id>:<source kind>:<provider id>`. */
  externalId: string
  ownerKind: string
  ownerId: string
  /** The identity `<account>/user/<id>` the owner record was assigned to at download, as a deal's assignee is kept. */
  ownerAssignee: string | null
  source: string
  name: string
  mime: string | null
  size: number | null
  externalCreatedAt: number | null
  /** Null once the disk cap dropped the file; its text stays. */
  localPath: string | null
  contentSha256: string | null
  text: string | null
  /** The `Extraction` status reading the text ended with. */
  extraction: string | null
  extractionError: string | null
  /** The CRM user id of the sign-in that downloaded it. */
  downloadedBy: string | null
  downloadedAt: number
}

export interface CrmFileHit {
  account: AccountKey
  file: Omit<CrmFileRow, "text">
  /** Some text around the first word found. */
  excerpt: string
}

export interface CrmFileSearch {
  words: string[]
  anyWord?: boolean
  /** A file holding any of these is left out. */
  without?: string[]
  /** Whole words only, no word they begin. */
  exact?: boolean
  /** Absent: every CRM account's. */
  accounts?: AccountKey[]
  /** Each limits its own account's rows to the files of records assigned to its user. */
  viewers?: CopyViewer[]
  limit?: number
  /** `false`: a word no row holds stays as typed, with no nearest spellings, for `search all --quick`. */
  respell?: boolean
}

export interface CrmFileStore {
  /** One downloaded file, replacing an earlier download of the same id. */
  save(key: AccountKey, file: CrmFileRow): Promise<void>
  get(key: AccountKey, externalId: string): Promise<CrmFileRow | undefined>
  /** The downloaded files of one record, without their text. */
  ofOwner(key: AccountKey, kind: string, id: string): Promise<Omit<CrmFileRow, "text">[]>
  /** The bytes of the files saved under `folder`; a copy saved elsewhere is the owner's and not counted. */
  storedBytes(key: AccountKey, folder: string): Promise<number>
  /** Files under `folder` whose text is stored, oldest download first: what the disk cap may drop. */
  droppable(key: AccountKey, folder: string): Promise<Omit<CrmFileRow, "text">[]>
  /** Where the account's downloaded files were saved, for `account remove` to list and delete. */
  savedPaths(key: AccountKey): Promise<string[]>
  /** The saved file is gone; the row and its text stay, so search still finds it. */
  forgetFile(key: AccountKey, externalId: string): Promise<void>
  find(search: CrmFileSearch): Promise<{ items: CrmFileHit[]; hasMore: boolean }>
  /** The account's `files.*` settings, each its default unless the owner set one in range. */
  limits(key: AccountKey): Promise<CrmFileLimits>
}

const MOST = 500

const CURRENTLY = (table: "deals" | "leads") =>
  `EXISTS (SELECT 1 FROM ${table} r WHERE r.account_id = f.account_id AND r.external_id = f.owner_id ` +
  "AND r.deleted_at IS NULL AND json_extract(r.metadata, '$.assignee') = ?)"
const EXCERPT = 240

const COLUMNS =
  "f.external_id, f.owner_kind, f.owner_id, f.owner_assignee, f.source, f.name, f.mime, f.size, " +
  "f.external_created_at, f.local_path, f.content_sha256, f.extraction, f.extraction_error, f.downloaded_by, " +
  "f.downloaded_at"

const text = (value: unknown) => (value === null || value === undefined ? null : String(value))
const number = (value: unknown) => (value === null || value === undefined ? null : Number(value))

const rowOf = (row: Record<string, unknown>): Omit<CrmFileRow, "text"> => ({
  externalId: String(row.external_id),
  ownerKind: String(row.owner_kind),
  ownerId: String(row.owner_id),
  ownerAssignee: text(row.owner_assignee),
  source: String(row.source),
  name: String(row.name),
  mime: text(row.mime),
  size: number(row.size),
  externalCreatedAt: number(row.external_created_at),
  localPath: text(row.local_path),
  contentSha256: text(row.content_sha256),
  extraction: text(row.extraction),
  extractionError: text(row.extraction_error),
  downloadedBy: text(row.downloaded_by),
  downloadedAt: Number(row.downloaded_at),
})

/**
 * One FTS5 phrase per word, quoted so no word is read as syntax; a word may start a longer one unless `exact`. A word
 * of `without` drops the rows holding it in the form a searched word would match.
 */
export const matchOf = (
  words: readonly string[],
  anyWord: boolean,
  exact: boolean,
  without: readonly string[] = [],
  corrections: ReadonlyMap<string, string[]> = new Map(),
): string | undefined => {
  const phrasesOf = (wanted: readonly string[]) => {
    const typed = wanted.map((word) => normalize(word).trim()).filter(Boolean)
    const phrases = typed.map((word) => {
      const fixes = corrections.get(word)
      if (fixes?.length) return `(${fixes.map((fix) => `"${fix}"`).join(" OR ")})`
      const quoted = `"${word.replaceAll('"', '""')}"`
      const starts = /^[\p{L}\p{N}]+$/u.test(word) ? wordStart(word, typed.length === 1) : !/\s/u.test(word)
      return exact || !starts ? quoted : `${quoted}*`
    })
    return [...new Set(phrases)]
  }
  const phrases = phrasesOf(words)
  if (!phrases.length) return undefined
  const match = phrases.join(anyWord ? " OR " : " AND ")
  const excluded = phrasesOf(without)
  return excluded.length ? `(${match}) NOT (${excluded.join(" OR ")})` : match
}

export const excerptOf = (body: string, words: readonly string[]): string => {
  const folded = fold(body)
  const at = words
    .map((word) => folded.indexOf(fold(word).trim()))
    .filter((index) => index >= 0)
    .sort((a, b) => a - b)[0]
  const start = Math.max(0, (at ?? 0) - EXCERPT / 4)
  return body
    .slice(start, start + EXCERPT)
    .replace(/\s+/gu, " ")
    .trim()
}

/** `store rebuild`: the normalized copies follow the current normalizer, then the word index is filled again. */
export const resetCrmFileWords = (database: CacheDatabase): number => {
  if (!database.prepare("SELECT 1 FROM sqlite_master WHERE name = 'crm_file_words'").get()) return 0
  return write(database, () => {
    const update = database.prepare("UPDATE crm_files SET normalized_text = ? WHERE id = ?")
    for (const row of database
      .prepare("SELECT id, text, normalized_text FROM crm_files WHERE text IS NOT NULL")
      .all()) {
      const normalized = normalize(String(row.text))
      if (normalized !== row.normalized_text) update.run(normalized, Number(row.id))
    }
    database.exec("INSERT INTO crm_file_words (crm_file_words) VALUES ('delete-all')")
    const { changes } = database
      .prepare(
        "INSERT INTO crm_file_words (rowid, normalized_text) SELECT id, normalized_text FROM crm_files " +
          "WHERE normalized_text <> ''",
      )
      .run()
    return Number(changes)
  })
}

export const crmFilesOver = (context: StoreContext): CrmFileStore => {
  const { database } = context
  const under = "substr(f.local_path, 1, length(?)) = ?"
  // `…/portal` must not take in `…/portal2/…`: the folder is matched with its separator.
  const inside = (folder: string) => (folder.endsWith(sep) ? folder : `${folder}${sep}`)

  const save = (key: AccountKey, file: CrmFileRow) =>
    write(database, () => {
      const accountId = accountPk(context, key)
      database
        .prepare(
          "INSERT INTO crm_files (account_id, external_id, owner_kind, owner_id, owner_assignee, source, name, " +
            "name_folded, mime, size, external_created_at, local_path, content_sha256, text, normalized_text, " +
            "extraction, extraction_error, downloaded_by, downloaded_at) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
            "ON CONFLICT (account_id, external_id) DO UPDATE SET owner_assignee = excluded.owner_assignee, " +
            "source = excluded.source, name = excluded.name, name_folded = excluded.name_folded, " +
            "mime = excluded.mime, size = excluded.size, external_created_at = excluded.external_created_at, " +
            "local_path = excluded.local_path, content_sha256 = excluded.content_sha256, text = excluded.text, " +
            "normalized_text = excluded.normalized_text, extraction = excluded.extraction, " +
            "extraction_error = excluded.extraction_error, downloaded_by = excluded.downloaded_by, " +
            "downloaded_at = excluded.downloaded_at",
        )
        .run(
          accountId,
          file.externalId,
          file.ownerKind,
          file.ownerId,
          file.ownerAssignee,
          file.source,
          file.name,
          fold(file.name),
          file.mime,
          file.size,
          file.externalCreatedAt,
          file.localPath,
          file.contentSha256,
          file.text,
          file.text === null ? null : normalize(file.text),
          file.extraction,
          file.extractionError,
          file.downloadedBy,
          file.downloadedAt,
        )
    })

  const rowsOf = (key: AccountKey, columns: string, where: string, ...params: (string | number)[]) => {
    const accountId = findAccountPk(context, key)
    if (accountId === undefined) return []
    return database
      .prepare(`SELECT ${columns} FROM crm_files f WHERE f.account_id = ? AND ${where}`)
      .all(accountId, ...params)
  }

  const find = async ({
    words,
    anyWord = false,
    without,
    exact = false,
    accounts,
    viewers = [],
    limit,
    respell = true,
  }: CrmFileSearch) => {
    const corrections = await respelledWords(context, words, SOURCE_WORDS.crmFiles, exact || !respell)
    const match = matchOf(words, anyWord, exact, without, corrections)
    if (!match) return { items: [], hasMore: false }
    const most = Math.min(Math.max(limit ?? 100, 1), MOST)
    const scoped = accounts?.map((one) => findAccountPk(context, one)).filter((one) => one !== undefined) ?? []
    if (accounts !== undefined && !scoped.length) return { items: [], hasMore: false }
    // A viewer limits only its own account; another account's rows pass it, as `seenBy` lets them.
    const limits = viewers.flatMap((viewer) => {
      const id = findAccountPk(context, viewer.account)
      return id === undefined ? [] : [{ id, assignee: viewer.assignee }]
    })
    const params: (string | number)[] = [match]
    let sql =
      `SELECT ${COLUMNS}, f.text, a.provider, a.external_id AS account FROM crm_files f ` +
      "JOIN accounts a ON a.id = f.account_id " +
      "JOIN (SELECT rowid, rank FROM crm_file_words WHERE crm_file_words MATCH ?) w ON w.rowid = f.id WHERE 1"
    if (accounts !== undefined) {
      sql += ` AND f.account_id IN (${scoped.map(() => "?").join(", ")})`
      for (const id of scoped) params.push(id)
    }
    for (const one of limits) {
      if (one.assignee === null) {
        sql += " AND f.account_id <> ?"
        params.push(one.id)
        continue
      }
      // A deal's or lead's file follows the copy's current assignee, so a reassigned deal takes its files along.
      sql +=
        " AND (f.account_id <> ? OR CASE f.owner_kind " +
        `WHEN 'deal' THEN ${CURRENTLY("deals")} WHEN 'lead' THEN ${CURRENTLY("leads")} ` +
        "ELSE f.owner_assignee = ? END)"
      params.push(one.id, one.assignee, one.assignee, one.assignee)
    }
    sql += " ORDER BY w.rank, f.downloaded_at DESC, f.id DESC LIMIT ?"
    params.push(most + 1)
    const hits = database
      .prepare(sql)
      .all(...params)
      .map(
        (row): CrmFileHit => ({
          account: { provider: String(row.provider), account: String(row.account) },
          file: rowOf(row),
          excerpt: excerptOf(String(row.text ?? ""), [...words, ...[...corrections.values()].flat()]),
        }),
      )
    return pageOfRows(hits, most)
  }

  return {
    save: async (key, file) => save(key, file),
    get: async (key, externalId) => {
      const [row] = rowsOf(key, `${COLUMNS}, f.text`, "f.external_id = ?", externalId)
      return row ? { ...rowOf(row), text: text(row.text) } : undefined
    },
    ofOwner: async (key, kind, id) =>
      rowsOf(
        key,
        COLUMNS,
        "f.owner_kind = ? AND f.owner_id = ? ORDER BY f.downloaded_at DESC, f.id DESC",
        kind,
        id,
      ).map(rowOf),
    storedBytes: async (key, folder) =>
      rowsOf(
        key,
        "coalesce(sum(f.size), 0) AS bytes",
        `f.local_path IS NOT NULL AND ${under}`,
        inside(folder),
        inside(folder),
      ).reduce((sum, row) => sum + Number(row.bytes), 0),
    droppable: async (key, folder) =>
      rowsOf(
        key,
        COLUMNS,
        `f.local_path IS NOT NULL AND ${under} AND coalesce(f.text, '') <> '' ORDER BY f.downloaded_at, f.id`,
        inside(folder),
        inside(folder),
      ).map(rowOf),
    savedPaths: async (key) =>
      rowsOf(key, "f.local_path", "f.local_path IS NOT NULL ORDER BY f.id").map((row) => String(row.local_path)),
    forgetFile: async (key, externalId) => {
      const accountId = findAccountPk(context, key)
      if (accountId === undefined) return
      write(database, () =>
        database
          .prepare("UPDATE crm_files SET local_path = NULL WHERE account_id = ? AND external_id = ?")
          .run(accountId, externalId),
      )
    },
    find: async (search) => find(search),
    limits: async (key) => crmFileLimits(database, key),
  }
}
