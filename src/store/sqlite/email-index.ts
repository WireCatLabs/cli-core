import { CHUNK_CHARS, type Chunk, type ChunkLine, chunkHash, cutChunks, splitText } from "../../conversations/chunks.js"
import { mailCore } from "../../conversations/mail-text.js"
import type { Stemmer, Stemmers } from "../../search/stem.js"
import { type CacheDatabase, isQueryOnly } from "../driver.js"
import { storeMailTypes, typeSavedMail } from "./email-types.js"
import { int, str } from "./events.js"
import { CORPORA, drainCorpus, indexQueued } from "./note-index.js"
import { assertOutsideWrite, letWaitersIn, withinBytes, write } from "./transaction.js"
import { dropUnusedVectors } from "./vector-index.js"

export const titleOf = (subject: string | null): string | null =>
  subject?.replace(/^\s*((re|fwd?|aw|wg)\s*:\s*)+/i, "").trim() || null

/**
 * Every piece of mail: a stretch of a thread, one email's attachment, or the text a model wrote about one email. A thread piece holds no email of its
 * own; `threadPieces` cuts the thread again to find which emails it spans.
 */
export const MAIL_PIECES = `(SELECT k.id, k.content_hash, k.chunkable_type AS type, k.chunkable_id AS owner, k.position,
    k.start_offset, k.end_offset, k.account_id, k.occurred_at,
    CASE k.chunkable_type WHEN 'email_enrichment' THEN k.chunkable_id ELSE a.attachable_id END AS email_id,
    CASE k.chunkable_type WHEN 'email_thread' THEN k.chunkable_id
      ELSE (SELECT email_thread_id FROM emails
        WHERE id = CASE k.chunkable_type WHEN 'email_enrichment' THEN k.chunkable_id ELSE a.attachable_id END) END AS thread_id
    FROM chunks k LEFT JOIN attachments a ON k.chunkable_type = 'attachment' AND a.id = k.chunkable_id
      AND a.attachable_type = 'email'
   WHERE k.chunkable_type IN ('email_thread', 'email_enrichment') OR a.id IS NOT NULL) p`

interface ThreadText {
  lines: ChunkLine[]
  at: Map<string, number | null>
}

/** A thread's live emails, oldest first, each as what it adds: its subject, then its own text. */
const threadText = (database: CacheDatabase, threadId: number): ThreadText => {
  const rows = database
    .prepare(
      `SELECT id, subject, coalesce(body_text, '') AS body, coalesce(from_name, from_address) AS sender,
         coalesce(received_at, sent_at) AS at
         FROM emails WHERE email_thread_id = ? AND deleted_at IS NULL ORDER BY coalesce(sent_at, received_at), id`,
    )
    .all(threadId)
  const earlier: string[] = []
  const at = new Map<string, number | null>()
  const lines = rows.map((row) => {
    const body = String(row.body)
    const core = mailCore(body, earlier)
    earlier.push(body)
    const subject = titleOf(str(row.subject))
    const said = subject ? `${subject}\n\n${core}` : core
    const sender = str(row.sender)
    at.set(String(row.id), int(row.at) ?? null)
    // The sender at the end, not as "Name: " before the subject: there a model read the sender as the topic of every
    // email they wrote (cli-testing knowledge-graph-memory/meaning-loss, Gemma in memo).
    return { id: String(row.id), sender: null, text: sender ? `${said}\n\nFrom: ${sender}` : said }
  })
  return { lines, at }
}

/**
 * A thread's pieces, email by email: a piece never spans two emails, so a hit names the email that holds it
 * (bench/mail-quality). A new reply adds its own pieces; every earlier one keeps its hash and so its vector.
 */
export const threadPieces = (database: CacheDatabase, threadId: number): Chunk[] =>
  cutThread(threadText(database, threadId).lines)

/** The one cut of a thread: what is stored, what is embedded and what a hit is read back from must agree. */
const cutThread = (lines: ChunkLine[]): Chunk[] => lines.flatMap((line) => cutChunks([line], CHUNK_CHARS))

const chunkThread = (database: CacheDatabase, threadId: number, now: number) => {
  const before = database
    .prepare("SELECT content_hash AS hash FROM chunks WHERE chunkable_type = 'email_thread' AND chunkable_id = ?")
    .all(threadId)
    .map(({ hash }) => String(hash))
  database.prepare("DELETE FROM chunks WHERE chunkable_type = 'email_thread' AND chunkable_id = ?").run(threadId)
  const thread = database
    .prepare("SELECT t.account_id, a.scope FROM email_threads t JOIN accounts a ON a.id = t.account_id WHERE t.id = ?")
    .get(threadId)
  if (thread) {
    const { lines, at } = threadText(database, threadId)
    const insert = database.prepare(
      `INSERT INTO chunks (chunkable_type, chunkable_id, position, start_offset, end_offset, content_hash, scope, account_id,
         occurred_at, created_at, updated_at) VALUES ('email_thread', ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
    )
    for (const [position, piece] of cutThread(lines).entries())
      insert.run(
        threadId,
        position,
        piece.text.length,
        piece.hash,
        str(thread.scope),
        Number(thread.account_id),
        at.get(piece.lastId) ?? null,
        now,
        now,
      )
  }
  dropUnusedVectors(database, before)
}

export const queueThreads = (database: CacheDatabase, ids: Iterable<number>) => {
  const queue = database.prepare(
    "INSERT OR IGNORE INTO email_index_pending (indexable_type, id) VALUES ('email_thread', ?)",
  )
  for (const id of ids) queue.run(id)
}

const ATTACHMENTS_OF_EMAIL = "SELECT id FROM attachments WHERE attachable_type = 'email' AND attachable_id = ?"

/** Drops the pieces of an email's attachment texts; answers their hashes, for `dropUnusedVectors` once new ones are in. */
export const dropAttachmentChunks = (database: CacheDatabase, emailId: number): string[] => {
  const hashes = database
    .prepare(
      `SELECT content_hash AS hash FROM chunks WHERE chunkable_type = 'attachment' AND chunkable_id IN (${ATTACHMENTS_OF_EMAIL})`,
    )
    .all(emailId)
    .map(({ hash }) => String(hash))
  database
    .prepare(`DELETE FROM chunks WHERE chunkable_type = 'attachment' AND chunkable_id IN (${ATTACHMENTS_OF_EMAIL})`)
    .run(emailId)
  return hashes
}

/** Each attachment's extracted text, in pieces for search by meaning, as an email's own text is. */
export const chunkAttachments = (database: CacheDatabase, accountId: number, emailId: number, now: number) => {
  const email = database
    .prepare(
      "SELECT a.scope, coalesce(e.received_at, e.sent_at) AS at FROM emails e JOIN accounts a ON a.id = e.account_id WHERE e.id = ?",
    )
    .get(emailId)
  const insert = database.prepare(
    `INSERT INTO chunks (chunkable_type, chunkable_id, position, start_offset, end_offset, content_hash, scope, account_id,
       occurred_at, created_at, updated_at) VALUES ('attachment', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const files = database
    .prepare("SELECT id, text FROM attachments WHERE attachable_type = 'email' AND attachable_id = ? AND text <> ''")
    .all(emailId)
  for (const file of files) {
    const text = String(file.text)
    for (const [position, { start, end }] of splitText(text, CHUNK_CHARS).entries())
      insert.run(
        Number(file.id),
        position,
        start,
        end,
        chunkHash(text.slice(start, end)),
        str(email?.scope),
        accountId,
        int(email?.at),
        now,
        now,
      )
  }
}

const MAIL_CUT = "mail_pieces_cut"
// Each change to a piece's text bumps this, so every store cuts its mail again once and re-embeds it.
const CUT = "email, sender at the end"

// Mail was once cut without cleaning, then across the emails of a thread, then with its sender before the subject; a store cut any of those ways is cut again.
const cutCurrently = (database: CacheDatabase) => {
  if (database.prepare("SELECT value FROM store_settings WHERE key = ?").get(MAIL_CUT)?.value !== CUT)
    write(database, () => {
      const single = database
        .prepare("SELECT DISTINCT content_hash AS hash FROM chunks WHERE chunkable_type = 'email'")
        .all()
        .map(({ hash }) => String(hash))
      database.prepare("DELETE FROM chunks WHERE chunkable_type = 'email'").run()
      queueThreads(
        database,
        database
          .prepare("SELECT id FROM email_threads")
          .all()
          .map(({ id }) => Number(id)),
      )
      dropUnusedVectors(database, single)
      database
        .prepare("INSERT OR REPLACE INTO store_settings (key, value, at) VALUES (?, ?, ?)")
        .run(MAIL_CUT, CUT, Date.now())
    })
}

const ATTACHMENT_EMAILS = 50

/** Threads one write queues for cutting. */
const QUEUE_THREADS = 2_000

/** How long one write of the word drain may go on taking batches: well inside another writer's 5 s wait. */
const DRAIN_BUDGET_MS = 250

export const drainEmailIndex = (
  database: CacheDatabase,
  stemmerFor: (stemmers: Stemmers) => Stemmer,
  until: () => boolean = () => false,
): number => {
  if (isQueryOnly(database)) return 0
  assertOutsideWrite(database)
  cutCurrently(database)
  const unqueued = `FROM email_index_pending q JOIN emails e ON e.id = q.id
    WHERE q.indexable_type = 'email' AND e.email_thread_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM email_index_pending t
      WHERE t.indexable_type = 'email_thread' AND t.id = e.email_thread_id)`
  // Read without the lock: after a first sync the queue holds every email of the account.
  const unqueuedThreads = database
    .prepare(`SELECT DISTINCT e.email_thread_id AS id ${unqueued}`)
    .all()
    .map(({ id }) => Number(id))
  for (let at = 0; at < unqueuedThreads.length; at += QUEUE_THREADS) {
    write(database, () => queueThreads(database, unqueuedThreads.slice(at, at + QUEUE_THREADS)))
    letWaitersIn()
  }
  // Attachments saved before their text was cut into pieces get them here, once. The ones without pieces are picked
  // from the indexes first: checking the text of every attachment read about 50 MB of a large store at each search.
  const unchunked = database
    .prepare(
      `WITH bare(id) AS MATERIALIZED (SELECT a.id FROM attachments a WHERE a.attachable_type = 'email'
          AND NOT EXISTS (SELECT 1 FROM chunks k WHERE k.chunkable_type = 'attachment' AND k.chunkable_id = a.id))
        SELECT DISTINCT e.id, e.account_id FROM bare JOIN attachments a ON a.id = bare.id
          JOIN emails e ON e.id = a.attachable_id
        WHERE a.text <> '' AND e.deleted_at IS NULL ORDER BY e.id`,
    )
    .all()
  // An email's attachments are cut again all together, so all of their text counts.
  const bytes = database.prepare(
    `SELECT coalesce(sum(length(CAST(text AS BLOB))), 0) AS n FROM attachments
      WHERE attachable_type = 'email' AND attachable_id = ?`,
  )
  const live = database.prepare("SELECT 1 FROM emails WHERE id = ? AND deleted_at IS NULL")
  // A few emails per write: all of them in one held the lock as long as cutting every text took, on each embed page.
  for (let at = 0; at < unchunked.length && !until(); ) {
    const batch = withinBytes(unchunked.slice(at, at + ATTACHMENT_EMAILS), ({ id }) => Number(bytes.get(Number(id))?.n))
    write(database, () => {
      for (const row of batch) {
        if (!live.get(Number(row.id))) continue
        const before = dropAttachmentChunks(database, Number(row.id))
        chunkAttachments(database, Number(row.account_id), Number(row.id), Date.now())
        dropUnusedVectors(database, before)
      }
    })
    at += batch.length
    if (at < unchunked.length) letWaitersIn()
  }
  const emails = drainCorpus(database, CORPORA.email, stemmerFor, { until, budgetMs: DRAIN_BUDGET_MS })
  const next = database.prepare(
    "SELECT id FROM email_index_pending WHERE indexable_type = 'email_thread' ORDER BY id LIMIT 50",
  )
  const done = database.prepare("DELETE FROM email_index_pending WHERE indexable_type = 'email_thread' AND id = ?")
  let threads = 0
  while (!until() && next.all().length > 0) {
    threads += write(database, () => {
      const ids = next.all().map(({ id }) => Number(id))
      for (const id of ids) {
        chunkThread(database, id, Date.now())
        done.run(id)
      }
      return ids.length
    })
    letWaitersIn()
  }
  return emails + threads
}

/** How many emails, and threads, queued before this save one save also indexes: the queue drains as mail syncs. */
const EMAIL_BACKLOG_ON_SAVE = 500
const THREAD_BACKLOG_ON_SAVE = 50

/**
 * Indexes and types the mail of these threads inside the save's own write, plus a little of what was queued before,
 * so the first search finds it done. A drain of
 * its own commits every 200 emails, and under a busy disk each commit's sync costs up to a second: 100,000 saved
 * emails took the first search 564 s (cli-testing performance/mail/types).
 */
export const indexSavedMail = (
  database: CacheDatabase,
  stemmerFor: (stemmers: Stemmers) => Stemmer,
  threadIds: readonly number[],
): void => {
  cutCurrently(database)
  const ids = (sql: string, ...params: (string | number)[]) =>
    database
      .prepare(sql)
      .all(...params)
      .map(({ id }) => Number(id))
  const saved = ids(
    `SELECT q.id FROM email_index_pending q JOIN emails e ON e.id = q.id
      WHERE q.indexable_type = 'email' AND e.email_thread_id IN (SELECT value FROM json_each(?))`,
    JSON.stringify(threadIds),
  )
  const backlog = ids(
    "SELECT id FROM email_index_pending WHERE indexable_type = 'email' ORDER BY id LIMIT ?",
    EMAIL_BACKLOG_ON_SAVE,
  )
  const emails = [...new Set([...saved, ...backlog])]
  // An email's words leave the queue with it, so its thread is queued first, as the drain does.
  database
    .prepare(
      `INSERT OR IGNORE INTO email_index_pending (indexable_type, id) SELECT DISTINCT 'email_thread', email_thread_id
         FROM emails WHERE id IN (SELECT value FROM json_each(?)) AND email_thread_id IS NOT NULL`,
    )
    .run(JSON.stringify(emails))
  indexQueued(database, CORPORA.email, stemmerFor, emails)
  const threads = new Set([
    ...ids(
      "SELECT id FROM email_index_pending WHERE indexable_type = 'email_thread' AND id IN (SELECT value FROM json_each(?))",
      JSON.stringify(threadIds),
    ),
    ...ids(
      "SELECT id FROM email_index_pending WHERE indexable_type = 'email_thread' ORDER BY id LIMIT ?",
      THREAD_BACKLOG_ON_SAVE,
    ),
  ])
  const done = database.prepare("DELETE FROM email_index_pending WHERE indexable_type = 'email_thread' AND id = ?")
  for (const id of threads) {
    chunkThread(database, id, Date.now())
    done.run(id)
  }
  typeSavedMail(database, threadIds)
}

/** Every email still waiting for its words, pieces or type, done a short write at a time until `until` answers true. */
export const catchUpMail = (
  database: CacheDatabase,
  stemmerFor: (stemmers: Stemmers) => Stemmer,
  until: () => boolean = () => false,
): void => {
  drainEmailIndex(database, stemmerFor, until)
  if (!until()) storeMailTypes(database, until)
}
