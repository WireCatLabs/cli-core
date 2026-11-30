import { withoutFrontMatter } from "../../documents/front-matter.js"
import { formatLocator, isLocator, parseLocator } from "../../domain/locator.js"
import type { CacheDatabase, SqlValue } from "../driver.js"

/** A message or a document `search all --later` reads: the hit itself, or a record written after it. */
export interface LaterRow {
  ref: string
  kind: "message" | "document"
  at: number
  text: string
  /** A message's chat, so the next message in it can be told apart. */
  chat?: number
}

/** Each method is one SQL statement. @experimental */
export interface LaterIndex {
  /** The records the hits name, with their whole text; a kind `--later` does not read is left out. */
  anchors(refs: readonly string[]): Promise<Map<string, LaterRow>>
  /** How many records of every words index hold each word, from the indexes' vocabularies. */
  docs(words: readonly string[]): Promise<Map<string, number>>
  /** Messages and documents after `after` up to `until` holding any of `terms`, oldest first. */
  newer(asked: { terms: readonly string[]; after: number; until: number; limit: number }): Promise<LaterRow[]>
  /** The messages of `chat` after `after` up to `until`, oldest first. */
  nextInChat(asked: { chat: number; after: number; until: number; limit: number }): Promise<LaterRow[]>
}

const WORD_TABLES = ["message_words", "document_words", "note_words", "email_words"] as const
const DOCUMENT_AT = "coalesce(d.external_updated_at, d.updated_at)"
const MESSAGES =
  "SELECT 'message' AS kind, m.id, m.sent_at AS at, m.text, m.chat_id AS chat, m.external_id AS message, " +
  "c.external_id AS chat_ref, a.provider, a.external_id AS account FROM messages m " +
  "JOIN chats c ON c.id = m.chat_id JOIN accounts a ON a.id = m.account_id"
const DOCUMENTS =
  `SELECT 'document' AS kind, d.id, ${DOCUMENT_AT} AS at, d.body AS text, NULL AS chat, NULL AS message, ` +
  "NULL AS chat_ref, NULL AS provider, NULL AS account FROM documents d"

const phraseOf = (term: string) => `"${term.replaceAll('"', '""')}"`
const marks = (n: number) => Array.from({ length: n }, () => "?").join(", ")

const rowOf = (row: Record<string, unknown>): LaterRow =>
  row.kind === "message"
    ? {
        ref: formatLocator({
          provider: String(row.provider),
          account: String(row.account),
          chat: String(row.chat_ref),
          message: String(row.message),
        }),
        kind: "message",
        at: Number(row.at),
        text: String(row.text ?? ""),
        chat: Number(row.chat),
      }
    : {
        ref: `document:${row.id}`,
        kind: "document",
        at: Number(row.at),
        text: withoutFrontMatter(String(row.text ?? "")),
      }

export const laterIndexOver = (database: CacheDatabase): LaterIndex => ({
  anchors: async (refs) => {
    const messages = refs.filter(isLocator).map(parseLocator)
    const documents = refs.flatMap((ref) => /^document:(\d+)$/u.exec(ref)?.[1] ?? []).map(Number)
    const parts: string[] = []
    const values: SqlValue[] = []
    if (messages.length) {
      parts.push(
        `WITH w(provider, account, chat, message) AS (VALUES ${messages.map(() => "(?, ?, ?, ?)").join(", ")}) ` +
          `${MESSAGES} JOIN w ON w.provider = a.provider AND w.account = a.external_id AND w.chat = c.external_id ` +
          "AND w.message = m.external_id WHERE m.deleted_at IS NULL",
      )
      for (const at of messages) values.push(at.provider, at.account, at.chat, at.message)
    }
    if (documents.length) {
      parts.push(`${DOCUMENTS} WHERE d.id IN (${marks(documents.length)}) AND d.deleted_at IS NULL`)
      for (const id of documents) values.push(id)
    }
    if (!parts.length) return new Map()
    // A WITH belongs to the whole compound select, so the messages' part comes first.
    const rows = database
      .prepare(parts.join(" UNION ALL "))
      .all(...values)
      .map(rowOf)
    return new Map(rows.map((row) => [row.ref, row]))
  },
  docs: async (words) => {
    if (!words.length) return new Map()
    const each = WORD_TABLES.map(
      (table) =>
        `SELECT term, doc FROM ${table}_vocab WHERE col = 'normalized_text' AND term IN (${marks(words.length)})`,
    )
    const rows = database
      .prepare(`SELECT term, sum(doc) AS doc FROM (${each.join(" UNION ALL ")}) GROUP BY term`)
      .all(...WORD_TABLES.flatMap(() => words))
    return new Map(rows.map((row) => [String(row.term), Number(row.doc)]))
  },
  newer: async ({ terms, after, until, limit }) => {
    if (!terms.length) return []
    const match = `normalized_text : (${terms.map(phraseOf).join(" OR ")})`
    return database
      .prepare(
        `SELECT * FROM (${MESSAGES} WHERE m.id IN (SELECT rowid FROM message_words WHERE message_words MATCH ?) ` +
          "AND m.sent_at > ? AND m.sent_at <= ? AND m.deleted_at IS NULL UNION ALL " +
          `${DOCUMENTS} WHERE d.id IN (SELECT rowid FROM document_words WHERE document_words MATCH ?) ` +
          `AND ${DOCUMENT_AT} > ? AND ${DOCUMENT_AT} <= ? AND d.deleted_at IS NULL) ORDER BY at, id LIMIT ?`,
      )
      .all(match, after, until, match, after, until, limit)
      .map(rowOf)
  },
  nextInChat: async ({ chat, after, until, limit }) =>
    database
      .prepare(
        `${MESSAGES} WHERE m.chat_id = ? AND m.sent_at > ? AND m.sent_at <= ? AND m.deleted_at IS NULL ` +
          "ORDER BY m.sent_at, m.id LIMIT ?",
      )
      .all(chat, after, until, limit)
      .map(rowOf),
})
