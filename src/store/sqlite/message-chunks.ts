import { sql } from "./drizzle/core.js"
import { dropGoneChunks } from "./gone-chunks.js"
import type { StoreContext } from "./open.js"
import { dropUnusedVectors } from "./vector-index.js"
import { indexPays, readsWhole, searchVectors } from "./vector-search.js"
import { dot } from "./vectors.js"

/** A live message with text, where it was said and by whom, and the chunk and vector it already has, if any. */
export interface MessageToEmbed {
  messagePk: number
  text: string
  sentAt: number
  chatTitle: string | null
  senderName: string | null
  hash: string | null
  embedded: boolean
}

type ToEmbedFilter = { chatKey?: number; model: string; after: number; every?: boolean }

const embeddedSql = (model: string) =>
  sql`EXISTS (SELECT 1 FROM embeddings v WHERE v.model = ${model} AND v.content_hash = k.content_hash)`

/**
 * Every live message with text, or with `every` false only those that surely need a vector: no chunk, no vector
 * of `model`, or text edited after the chunk was written. SQLite picks them, so no other message is read out.
 */
const toEmbedFrom = (accountPk: number, { chatKey, model, after, every = true }: ToEmbedFilter) => sql`FROM messages m
    JOIN chats c ON c.id = m.chat_id
    LEFT JOIN identities i ON i.id = m.sender_identity_id
    LEFT JOIN chunks k ON k.chunkable_type = 'message' AND k.chunkable_id = m.id AND k.position = 0
  WHERE m.account_id = ${accountPk} AND m.deleted_at IS NULL AND trim(m.text) <> '' AND m.id > ${after}
    ${chatKey === undefined ? sql`` : sql`AND m.chat_id = ${chatKey}`}
    ${
      every
        ? sql``
        : sql`AND (k.id IS NULL OR NOT ${embeddedSql(model)} OR EXISTS (SELECT 1 FROM message_revisions r
            WHERE r.message_id = m.id AND r.created_at >= k.updated_at))`
    }`

/** Live messages with text of the account, by pk after `after`; the caller compares hashes. */
export const messagesToEmbed = (
  { orm }: StoreContext,
  accountPk: number,
  { limit, ...filter }: ToEmbedFilter & { limit: number },
): MessageToEmbed[] =>
  orm
    .all<{
      messagePk: number
      text: string
      sentAt: number
      chatTitle: string | null
      senderName: string | null
      hash: string | null
      embedded: number
    }>(
      sql`SELECT m.id AS messagePk, m.text, m.sent_at AS sentAt, c.title AS chatTitle, i.name AS senderName,
          k.content_hash AS hash, ${embeddedSql(filter.model)} AS embedded
        ${toEmbedFrom(accountPk, filter)}
        ORDER BY m.id LIMIT ${limit}`,
    )
    .map((row) => ({ ...row, embedded: row.embedded === 1 }))

const checkedSetting = (accountPk: number, model: string) => `message-vectors.checked:${accountPk}:${model}`

/** When every message's chunk of `model` was last compared with its text, chat and sender as they are now. */
export const messagesCheckedAt = ({ database }: StoreContext, accountPk: number, model: string): number | undefined => {
  const row = database.prepare("SELECT value FROM store_settings WHERE key = ?").get(checkedSetting(accountPk, model))
  return row ? Number(row.value) : undefined
}

export const markMessagesChecked = (
  { database, now }: StoreContext,
  accountPk: number,
  model: string,
  at: number,
): void => {
  database
    .prepare("INSERT OR REPLACE INTO store_settings (key, value, at) VALUES (?, ?, ?)")
    .run(checkedSetting(accountPk, model), String(at), now())
}

/** How many messages `messagesToEmbed` would give after `after`, counted without reading them out. */
export const countMessagesToEmbed = ({ orm }: StoreContext, accountPk: number, filter: ToEmbedFilter): number =>
  orm.get<{ n: number }>(sql`SELECT count(*) AS n ${toEmbedFrom(accountPk, filter)}`)?.n ?? 0

/** Makes each hash its message's chunk; the vectors are saved apart, by `saveVectors`. */
export const saveMessageChunks = (
  context: StoreContext,
  accountPk: number,
  chunks: { messagePk: number; hash: string; length: number; occurredAt: number }[],
): void => {
  const { orm, now } = context
  const at = now()
  const scope =
    orm.get<{ scope: string | null }>(sql`SELECT scope FROM accounts WHERE id = ${accountPk}`)?.scope ?? null
  const old = new Set<string>()
  for (const { messagePk, hash, length, occurredAt } of chunks) {
    const held = orm.get<{ hash: string }>(
      sql`SELECT content_hash AS hash FROM chunks
        WHERE chunkable_type = 'message' AND chunkable_id = ${messagePk} AND position = 0`,
    )
    if (held?.hash === hash) continue
    if (held) old.add(held.hash)
    orm.run(sql`DELETE FROM chunks WHERE chunkable_type = 'message' AND chunkable_id = ${messagePk} AND position = 0`)
    orm.run(
      sql`INSERT INTO chunks (chunkable_type, chunkable_id, position, start_offset, end_offset, content_hash, scope,
          account_id, occurred_at, created_at, updated_at)
        VALUES ('message', ${messagePk}, 0, 0, ${length}, ${hash}, ${scope}, ${accountPk}, ${occurredAt}, ${at}, ${at})`,
    )
  }
  dropUnusedVectors(context.database, old)
}

/**
 * Drops the chunks of the account's messages that are gone, deleted or emptied, with the vectors nothing else
 * uses: no trigger does it for messages, and a deleted message keeps no trace of its text.
 */
export const dropGoneMessageChunks = ({ database }: StoreContext, accountPk: number): number =>
  dropGoneChunks(database, {
    type: "message",
    live: "EXISTS (SELECT 1 FROM messages m WHERE m.id = k.chunkable_id AND m.deleted_at IS NULL AND trim(m.text) <> '')",
    where: `k.account_id = ${Number(accountPk)}`,
  })

/** Whether any message of the account has a vector of `model`. */
export const hasMessageVectors = ({ orm }: StoreContext, accountPk: number, model: string): boolean =>
  orm.get(
    sql`SELECT 1 FROM chunks k JOIN embeddings v ON v.model = ${model} AND v.content_hash = k.content_hash
      WHERE k.chunkable_type = 'message' AND k.account_id = ${accountPk} LIMIT 1`,
  ) !== undefined

export interface NearestMessage {
  chatId: string
  messageId: string
  score: number
}

const SCAN_PAGE = 5_000

type MessageFilter = { chatKey?: number; model: string; since?: number; before?: number; pks?: number[] }

/** The scan's rows: one page after `after`, or the `ids` the index picked. */
const messageRows = (
  { orm }: StoreContext,
  accountPk: number,
  { chatKey, model, since, before, pks }: MessageFilter,
  rows: { after: number } | { ids: number[] },
) =>
  orm.all<{ id: number; hash: string; chatId: string; messageId: string; vector: Uint8Array }>(
    sql`SELECT k.id, k.content_hash AS hash, ch.external_id AS chatId, m.external_id AS messageId, v.vector
      FROM chunks k CROSS JOIN messages m ON m.id = k.chunkable_id AND m.deleted_at IS NULL
        JOIN chats ch ON ch.id = m.chat_id
        JOIN embeddings v ON v.model = ${model} AND v.content_hash = k.content_hash
      WHERE k.chunkable_type = 'message' AND k.position = 0 AND k.account_id = ${accountPk}
        ${chatKey === undefined ? sql`AND ch.searchable = 1` : sql`AND m.chat_id = ${chatKey}`}
        ${since === undefined ? sql`` : sql`AND m.sent_at >= ${since}`}
        ${before === undefined ? sql`` : sql`AND m.sent_at < ${before}`}
        ${pks === undefined ? sql`` : sql`AND k.chunkable_id IN (SELECT value FROM json_each(${JSON.stringify(pks)}))`}
        ${
          "ids" in rows
            ? sql`AND k.id IN (SELECT value FROM json_each(${JSON.stringify(rows.ids)})) ORDER BY k.id`
            : sql`AND k.id > ${rows.after} ORDER BY k.id LIMIT ${SCAN_PAGE}`
        }`,
  )

/**
 * Each of the account's messages among `pks` that has a vector of `model`, scored against `query`, best first; with
 * `limit`, the best `limit`, through the index when the account's `pks` are more than `readsWhole` reads itself and
 * not so few of its messages that `indexPays` says no.
 */
export const scoreMessages = async (
  context: StoreContext,
  accountPk: number,
  { model, query, pks, limit }: { model: string; query: Float32Array; pks: number[]; limit?: number },
): Promise<NearestMessage[]> => {
  const count = (sql: string, ...values: (number | string)[]) =>
    Number(context.database.prepare(`SELECT count(*) AS n FROM chunks WHERE ${sql}`).get(...values)?.n ?? 0)
  // `+account_id` here and in `scoredMessages`: by the account index SQLite read every chunk of the account to keep
  // the few `pks` (161 MB cold on the owner's store for 17k own messages); the unique key finds each in 17 MB.
  const within = () =>
    count(
      "chunkable_type = 'message' AND position = 0 AND +account_id = ? AND chunkable_id IN (SELECT value FROM json_each(?))",
      accountPk,
      JSON.stringify(pks),
    )
  const asksIndex = (held: number) =>
    !readsWhole(held) && indexPays(held, count("account_id = ? AND chunkable_type = 'message'", accountPk), limit ?? 0)
  if (limit !== undefined && !readsWhole(pks.length) && asksIndex(within())) {
    const indexed = await indexedMessages(context, accountPk, { model, pks, limit, query })
    if (indexed) return indexed
  }
  const scored = scoredMessages(context, accountPk, { model, query, pks })
  return limit === undefined ? scored : scored.slice(0, limit)
}

const scoredMessages = (
  { orm }: StoreContext,
  accountPk: number,
  { model, query, pks }: { model: string; query: Float32Array; pks: number[] },
): NearestMessage[] =>
  orm
    .all<{ chatId: string; messageId: string; vector: Uint8Array }>(
      sql`SELECT ch.external_id AS chatId, m.external_id AS messageId, v.vector
        FROM chunks k CROSS JOIN messages m ON m.id = k.chunkable_id AND m.deleted_at IS NULL
          JOIN chats ch ON ch.id = m.chat_id AND ch.searchable = 1
          JOIN embeddings v ON v.model = ${model} AND v.content_hash = k.content_hash
        WHERE k.chunkable_type = 'message' AND k.position = 0 AND +k.account_id = ${accountPk}
          AND k.chunkable_id IN (SELECT value FROM json_each(${JSON.stringify(pks)}))`,
    )
    .map(({ chatId, messageId, vector }) => ({ chatId, messageId, score: dot(query, vector) }))
    .sort((a, b) => b.score - a.score)

/** The account's live messages nearest to `query` by their vector of `model`, best first. */
export const nearestMessages = async (
  context: StoreContext,
  accountPk: number,
  { limit, query, ...filter }: MessageFilter & { limit: number; query: Float32Array },
): Promise<NearestMessage[]> => {
  const indexed = await indexedMessages(context, accountPk, { limit, query, ...filter })
  if (indexed) return indexed
  const found: (NearestMessage & { id: number })[] = []
  let after = 0
  for (;;) {
    const rows = messageRows(context, accountPk, filter, { after })
    for (const row of rows) found.push(scoreOf(query, row))
    const last = rows.at(-1)
    if (!last || rows.length < SCAN_PAGE) break
    after = last.id
  }
  return plain(bestOf(found, limit))
}

const scoreOf = (query: Float32Array, row: { id: number; chatId: string; messageId: string; vector: Uint8Array }) => ({
  id: row.id,
  chatId: row.chatId,
  messageId: row.messageId,
  score: dot(query, row.vector),
})
// Stable, so equal scores keep the scan's order, by chunk id.
const bestOf = (found: (NearestMessage & { id: number })[], limit: number) =>
  found.sort((a, b) => b.score - a.score).slice(0, limit)
const plain = (found: (NearestMessage & { id: number })[]) =>
  found.map(({ chatId, messageId, score }) => ({ chatId, messageId, score }))

/** `nearestMessages` by the index, or `undefined` when it cannot answer. */
const indexedMessages = async (
  context: StoreContext,
  accountPk: number,
  { limit, query, ...filter }: MessageFilter & { limit: number; query: Float32Array },
): Promise<NearestMessage[] | undefined> => {
  const indexed = await searchVectors(
    context.database,
    filter.model,
    {
      kind: "message",
      account: accountPk,
      ...(filter.chatKey === undefined ? {} : { chat: filter.chatKey }),
      ...(filter.since === undefined ? {} : { since: filter.since }),
      ...(filter.before === undefined ? {} : { before: filter.before }),
    },
    query,
    limit,
    (candidates) => {
      const hashes = new Map(candidates.map(({ id, hash }) => [id, hash]))
      const results = bestOf(
        messageRows(context, accountPk, filter, { ids: [...hashes.keys()] })
          .filter((row) => hashes.get(row.id) === row.hash)
          .map((row) => scoreOf(query, row)),
        limit,
      )
      return { results, best: results.map(({ id }) => id) }
    },
  )
  return indexed && plain(indexed)
}
