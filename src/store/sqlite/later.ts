import { withoutFrontMatter } from "../../documents/front-matter.js"
import { formatLocator, isLocator, parseLocator } from "../../domain/locator.js"
import type { CacheDatabase, SqlValue } from "../driver.js"
import { normalize } from "../normalize.js"

/** A message, a mail or a document `search all --later` reads: the hit itself, or a record written after it. */
export interface LaterRow {
  ref: string
  kind: "message" | "mail" | "document"
  at: number
  text: string
  /** A message's chat, so the next message in it can be told apart. */
  chat?: number
  /** A mail's thread, so a newer mail in it can be found however late it came. */
  thread?: number
  /** A document's title, so a newer copy under the same title can be found. */
  title?: string
  /** A message's place in its conversation, so the next message of a busy group can be told from an answer. */
  said?: Said
}

export interface Said {
  /** The message's own id in its chat, which a reply names. */
  message: string
  /** The person, or the chat posting as itself, who sent it. */
  sender?: string
  replyTo?: string
  own: boolean
  /** `private`: a dialog or the owner's saved messages; `other`: a channel or a chat of unknown kind. */
  chat: "private" | "group" | "other"
  /** The chat's member count, when the store has one. */
  members?: number
}

/** Each method is one SQL statement, `docs` a few per word. @experimental */
export interface LaterIndex {
  /** The records the hits name, with their whole text; a kind `--later` does not read is left out. */
  anchors(refs: readonly string[]): Promise<Map<string, LaterRow>>
  /**
   * How many records of every words index hold each word, counted no further than `cap`: only a rare word's count
   * is read. The vocabularies' counts read every common word's whole list, 37–44 MB cold on the owner's store.
   */
  docs(words: readonly string[], cap: number): Promise<Map<string, number>>
  /** Messages, mail and documents after `after` up to `until` holding any of `terms`, oldest first. */
  newer(asked: { terms: readonly string[]; after: number; until: number; limit: number }): Promise<LaterRow[]>
  /** The messages of `chat` after `after` up to `until`, oldest first. */
  nextInChat(asked: { chat: number; after: number; until: number; limit: number }): Promise<LaterRow[]>
  /** How many people sent the last `limit` messages of `chat` up to `until`. */
  senders(asked: { chat: number; until: number; limit: number }): Promise<number>
  /**
   * The newest record after `after` up to `until` that is the same thing as the anchor: a mail of its thread, or a
   * document under its title (`title`, compared without case).
   */
  newestOfSame(asked: { thread?: number; title?: string; after: number; until: number }): Promise<LaterRow | undefined>
}

const WORD_TABLES = ["message_words", "document_words", "note_words", "email_words"] as const
const DOCUMENT_AT = "coalesce(d.external_updated_at, d.updated_at)"
const MAIL_AT = "coalesce(e.sent_at, e.received_at)"
const MESSAGES =
  "SELECT 'message' AS kind, m.id, m.sent_at AS at, m.text, m.chat_id AS chat, m.external_id AS message, " +
  "c.external_id AS chat_ref, a.provider, a.external_id AS account, NULL AS thread, NULL AS title, " +
  "m.reply_to_external_id AS reply_to, " +
  "coalesce(CAST(m.sender_identity_id AS TEXT), 'chat:' || m.sender_chat_external_id) AS sender, m.outgoing AS own, " +
  "c.kind AS chat_kind, c.participants_count AS members " +
  "FROM messages m JOIN chats c ON c.id = m.chat_id JOIN accounts a ON a.id = m.account_id"
const NOT_SAID = "NULL AS reply_to, NULL AS sender, NULL AS own, NULL AS chat_kind, NULL AS members"
const MAILS =
  `SELECT 'mail' AS kind, e.id, ${MAIL_AT} AS at, ` +
  "coalesce(e.subject, '') || char(10) || coalesce(e.body_text, e.snippet, '') AS text, NULL AS chat, " +
  "e.external_id AS message, t.external_id AS chat_ref, a.provider, a.external_id AS account, " +
  `e.email_thread_id AS thread, NULL AS title, ${NOT_SAID} FROM emails e ` +
  "JOIN email_threads t ON t.id = e.email_thread_id JOIN accounts a ON a.id = e.account_id"
const DOCUMENTS =
  `SELECT 'document' AS kind, d.id, ${DOCUMENT_AT} AS at, d.body AS text, NULL AS chat, NULL AS message, ` +
  `NULL AS chat_ref, NULL AS provider, NULL AS account, NULL AS thread, d.title AS title, ${NOT_SAID} ` +
  "FROM documents d"

/** A document search shows: not deleted, not a folder, not a catalog entry switched off. */
const LIVE_DOCUMENT =
  "d.deleted_at IS NULL AND d.kind <> 'folder' AND coalesce(json_extract(d.metadata, '$.catalog.active'), 1) = 1"

const titleWords = (title: string) => (normalize(title).match(/[\p{L}\p{N}]+/gu) ?? []).join(" ")

const phraseOf = (term: string) => `"${term.replaceAll('"', '""')}"`
const marks = (n: number) => Array.from({ length: n }, () => "?").join(", ")

const CHAT_OF_KIND: Readonly<Record<string, Said["chat"]>> = { dialog: "private", saved: "private", group: "group" }

const rowOf = (row: Record<string, unknown>): LaterRow => {
  if (row.kind === "document")
    return {
      ref: `document:${row.id}`,
      kind: "document",
      at: Number(row.at),
      text: withoutFrontMatter(String(row.text ?? "")),
      ...(row.title == null ? {} : { title: String(row.title) }),
    }
  const ref = formatLocator({
    provider: String(row.provider),
    account: String(row.account),
    chat: String(row.chat_ref),
    message: String(row.message),
  })
  if (row.kind === "mail")
    return { ref, kind: "mail", at: Number(row.at), text: String(row.text ?? ""), thread: Number(row.thread) }
  return {
    ref,
    kind: "message",
    at: Number(row.at),
    text: String(row.text ?? ""),
    chat: Number(row.chat),
    said: {
      message: String(row.message),
      ...(row.sender == null ? {} : { sender: String(row.sender) }),
      ...(row.reply_to == null ? {} : { replyTo: String(row.reply_to) }),
      own: Boolean(row.own),
      chat: CHAT_OF_KIND[String(row.chat_kind)] ?? "other",
      ...(row.members == null ? {} : { members: Number(row.members) }),
    },
  }
}

const idOf = (row: LaterRow) => Number(row.ref.slice("document:".length))

/** Ids bound in one `IN (…)`: well under SQLite's variable limit. */
const IDS_AT_ONCE = 500

/**
 * Document ids by folded title, read once per index (one search) and only when a hit is a titled document. The scan
 * reads id and title alone: a document's time and metadata sit after its body, so reading them walks every body's
 * overflow pages. Reading them per hit took 0.44 s warm and 0.6 s cold a page on 1,534 documents, 7.5 s warm at 46,000;
 * this read takes 6 ms warm and 75 ms cold, 0.19 s and 2.1 s (cli-testing performance/search/real-search-bench).
 */
const titlesOf = (database: CacheDatabase) => {
  let byTitle: Map<string, number[]> | undefined
  return () => {
    if (byTitle) return byTitle
    byTitle = new Map()
    for (const row of database.prepare("SELECT d.id, d.title FROM documents d WHERE d.title IS NOT NULL").all()) {
      const key = titleWords(String(row.title))
      const ids = byTitle.get(key)
      if (ids) ids.push(Number(row.id))
      else byTitle.set(key, [Number(row.id)])
    }
    return byTitle
  }
}

export const laterIndexOver = (database: CacheDatabase): LaterIndex => {
  const titles = titlesOf(database)
  return {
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
        // A mail's ref has a message's shape; the same `w` finds it among the emails.
        parts.push(
          `${MAILS} JOIN w ON w.provider = a.provider AND w.account = a.external_id AND w.chat = t.external_id ` +
            "AND w.message = e.external_id WHERE e.deleted_at IS NULL",
        )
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
    docs: async (words, cap) => {
      const held = WORD_TABLES.map((table) =>
        database.prepare(`SELECT count(*) AS n FROM (SELECT 1 FROM ${table} WHERE ${table} MATCH ? LIMIT ?)`),
      )
      const docs = new Map<string, number>()
      for (const word of words) {
        let count = 0
        for (const statement of held) {
          if (count >= cap) break
          count += Number(statement.get(`normalized_text : ${phraseOf(word)}`, cap - count)?.n ?? 0)
        }
        if (count) docs.set(word, count)
      }
      return docs
    },
    newer: async ({ terms, after, until, limit }) => {
      if (!terms.length) return []
      const match = `normalized_text : (${terms.map(phraseOf).join(" OR ")})`
      return database
        .prepare(
          `SELECT * FROM (${MESSAGES} WHERE m.id IN (SELECT rowid FROM message_words WHERE message_words MATCH ?) ` +
            "AND m.sent_at > ? AND m.sent_at <= ? AND m.deleted_at IS NULL UNION ALL " +
            `${MAILS} WHERE e.id IN (SELECT rowid FROM email_words WHERE email_words MATCH ?) ` +
            `AND ${MAIL_AT} > ? AND ${MAIL_AT} <= ? AND e.deleted_at IS NULL AND coalesce(e.draft, 0) = 0 UNION ALL ` +
            `${DOCUMENTS} WHERE d.id IN (SELECT rowid FROM document_words WHERE document_words MATCH ?) ` +
            `AND ${DOCUMENT_AT} > ? AND ${DOCUMENT_AT} <= ? AND d.deleted_at IS NULL) ORDER BY at, id LIMIT ?`,
        )
        .all(match, after, until, match, after, until, match, after, until, limit)
        .map(rowOf)
    },
    newestOfSame: async ({ thread, title, after, until }) => {
      if (thread !== undefined) {
        const row = database
          .prepare(
            `${MAILS} WHERE e.email_thread_id = ? AND ${MAIL_AT} > ? AND ${MAIL_AT} <= ? AND e.deleted_at IS NULL ` +
              `AND t.deleted_at IS NULL AND coalesce(e.draft, 0) = 0 ORDER BY ${MAIL_AT} DESC, e.id DESC LIMIT 1`,
          )
          .get(thread, after, until)
        return row ? rowOf(row) : undefined
      }
      if (title === undefined) return undefined
      // Titles are compared as search reads them, in any script and spacing, which SQL's lower() cannot do: folded
      // once, then only the documents under the same title are read.
      const ids = titles().get(titleWords(title)) ?? []
      let newest: LaterRow | undefined
      for (let start = 0; start < ids.length; start += IDS_AT_ONCE) {
        const some = ids.slice(start, start + IDS_AT_ONCE)
        const row = database
          .prepare(
            `${DOCUMENTS} WHERE d.id IN (${marks(some.length)}) AND ${DOCUMENT_AT} > ? AND ${DOCUMENT_AT} <= ? AND ` +
              `${LIVE_DOCUMENT} ORDER BY ${DOCUMENT_AT} DESC, d.id DESC LIMIT 1`,
          )
          .get(...some, after, until)
        const found = row ? rowOf(row) : undefined
        if (found && (!newest || found.at > newest.at || (found.at === newest.at && idOf(found) > idOf(newest))))
          newest = found
      }
      return newest
    },
    nextInChat: async ({ chat, after, until, limit }) =>
      database
        .prepare(
          `${MESSAGES} WHERE m.chat_id = ? AND m.sent_at > ? AND m.sent_at <= ? AND m.deleted_at IS NULL ` +
            "ORDER BY m.sent_at, m.id LIMIT ?",
        )
        .all(chat, after, until, limit)
        .map(rowOf),
    senders: async ({ chat, until, limit }) =>
      Number(
        database
          .prepare(
            "SELECT count(DISTINCT sender) AS n FROM (SELECT coalesce(CAST(sender_identity_id AS TEXT), 'chat:' || " +
              "sender_chat_external_id) AS sender FROM messages WHERE chat_id = ? AND sent_at <= ? AND deleted_at IS NULL " +
              "ORDER BY sent_at DESC LIMIT ?)",
          )
          .get(chat, until, limit)?.n ?? 0,
      ),
  }
}
