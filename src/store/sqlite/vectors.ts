import { chunkHash, chunkTextOf, type TextRange } from "../../conversations/chunks.js"
import { isQueryOnly } from "../driver.js"
import { type SQL, sql } from "./drizzle/core.js"
import type { StoreContext } from "./open.js"
import { isBusy, rollBack } from "./transaction.js"
import { ensureVectorIndex, unitVector } from "./vector-index.js"
import { searchVectors } from "./vector-search.js"

/** A chunk of the chat's current build: its hash, and the messages its text is cut from. */
export interface ChunkToEmbed {
  hash: string
  lines: { id: string; sender: string | null; text: string }[]
}

/** No planner statistics in the store: without CROSS JOIN SQLite reads every chunk of the store, of every chat. */
const currentChunks = (
  chatKey: number,
) => sql`SELECT k.content_hash, k.chunkable_id AS conversation_id, r.first_message_id,
    r.last_message_id, r.text_start, r.text_end FROM conversations c
    CROSS JOIN chunks k ON k.chunkable_type = 'conversation' AND k.chunkable_id = c.id
    JOIN chunk_messages r ON r.chunk_id = k.id
  WHERE c.chat_id = ${chatKey}
    AND c.build = (SELECT s.current_build FROM conversation_state s WHERE s.chat_id = ${chatKey})`

/**
 * Chunks of the current build with no vector of `model`, ordered by hash from `after`, each with the
 * messages its text is cut from — the text itself is never stored, so it is read again here.
 */
export const chunksToEmbed = (
  { orm }: StoreContext,
  chatKey: number,
  model: string,
  { after, limit }: { after?: string; limit: number },
): ChunkToEmbed[] => {
  const chunks = orm.all<{
    hash: string
    conversation: number
    first: number
    last: number
    start: number | null
    end: number | null
  }>(
    sql`SELECT k.content_hash AS hash, min(k.conversation_id) AS conversation, k.first_message_id AS first,
        k.last_message_id AS last, k.text_start AS start, k.text_end AS end
      FROM (${currentChunks(chatKey)}) k
      WHERE k.content_hash > ${after ?? ""}
        AND NOT EXISTS (SELECT 1 FROM embeddings v WHERE v.model = ${model} AND v.content_hash = k.content_hash)
      GROUP BY k.content_hash ORDER BY k.content_hash LIMIT ${limit}`,
  )
  return chunks.map(({ hash, conversation, first, last, start, end }) => {
    const range = rangeOf(start, end)
    return {
      hash,
      lines: chunkLines(orm, conversation, first, last).flatMap(({ deleted, ...line }) =>
        deleted ? [] : [range === undefined ? line : { ...line, text: line.text.slice(range.start, range.end) }],
      ),
    }
  })
}

const rangeOf = (start: number | null, end: number | null): TextRange | undefined =>
  start === null || end === null ? undefined : { start, end }

/** A chunk's messages as they are now, the deleted ones flagged: what `embed` hashes and a search checks. */
const chunkLines = (orm: StoreContext["orm"], conversation: number, first: number, last: number) =>
  orm
    .all<{ id: string; sender: string | null; text: string; deleted: number }>(
      sql`SELECT m.external_id AS id, m.sender_name AS sender, m.text, m.deleted_at IS NOT NULL AS deleted
        FROM conversation_messages cm
        JOIN messages m ON m.id = cm.message_id
        JOIN messages f ON f.id = ${first} JOIN messages l ON l.id = ${last}
        WHERE cm.conversation_id = ${conversation}
          AND (m.sent_at, m.id) >= (f.sent_at, f.id) AND (m.sent_at, m.id) <= (l.sent_at, l.id)
        ORDER BY m.sent_at, m.id`,
    )
    .map(({ deleted, ...line }) => ({ ...line, deleted: Boolean(deleted) }))

/**
 * Whether a found chunk still says what its vector encodes. A build never makes a deleted message a member,
 * so any deleted one in range went after the build: the hit goes, whatever text is left.
 */
export const chunkFreshness = (
  { orm }: StoreContext,
  { conversationPk, firstMessagePk, lastMessagePk, hash, range }: NearestChunk,
): "current" | "stale" | "deleted" => {
  const lines = chunkLines(orm, conversationPk, firstMessagePk, lastMessagePk)
  if (lines.some(({ deleted }) => deleted)) return "deleted"
  return chunkHash(chunkTextOf(lines, range)) === hash ? "current" : "stale"
}

/**
 * Drops every vector of a chunk that held this just-deleted message, of every model, unless a current chunk
 * with no deleted message or any other corpus chunk still uses its text: vectors are keyed by text alone.
 */
export const purgeVectorHashes = (context: StoreContext, hashes: readonly string[]): void => {
  const { orm } = context
  const unique = new Set(hashes)
  if (unique.size === 0) return
  const models = orm.all<{ model: string }>(sql`SELECT DISTINCT model FROM embeddings`).map(({ model }) => model)
  for (const hash of unique) {
    let offset = 0
    let valid = false
    for (;;) {
      // `+` keeps SQLite on the hash index: by chunk type it read every conversation chunk for each hash.
      const candidates = orm.all<{
        conversation: number
        first: number
        last: number
        start: number | null
        end: number | null
      }>(sql`SELECT k.chunkable_id AS conversation, r.first_message_id AS first,
        r.last_message_id AS last, r.text_start AS start, r.text_end AS end
        FROM chunks k JOIN chunk_messages r ON r.chunk_id = k.id
        JOIN conversations c ON +k.chunkable_type = 'conversation' AND c.id = k.chunkable_id
        JOIN conversation_state s ON s.chat_id = c.chat_id AND s.current_build = c.build
        WHERE k.content_hash = ${hash} ORDER BY k.chunkable_id, k.position LIMIT 100 OFFSET ${offset}`)
      valid = candidates.some(({ conversation, first, last, start, end }) => {
        const lines = chunkLines(orm, conversation, first, last)
        return !lines.some(({ deleted }) => deleted) && chunkHash(chunkTextOf(lines, rangeOf(start, end))) === hash
      })
      if (valid || candidates.length < 100) break
      offset += candidates.length
      if (offset >= 1000) {
        valid = true
        break
      }
    }
    // By the full key, model first: by hash alone each delete read the whole key.
    if (!valid)
      for (const model of models)
        orm.run(sql`DELETE FROM embeddings WHERE model = ${model} AND content_hash = ${hash}
          AND NOT EXISTS (SELECT 1 FROM chunks WHERE content_hash = ${hash} AND chunkable_type <> 'conversation')`)
  }
}

export const purgeVectorsOf = (context: StoreContext, messagePk: number): void => {
  const hashes = context.orm.all<{ hash: string }>(sql`SELECT DISTINCT k.content_hash AS hash
    FROM conversation_messages cm JOIN messages m ON m.id = cm.message_id
    JOIN chunks k ON k.chunkable_type = 'conversation' AND k.chunkable_id = cm.conversation_id
    JOIN chunk_messages r ON r.chunk_id = k.id
    JOIN messages f ON f.id = r.first_message_id JOIN messages l ON l.id = r.last_message_id
    WHERE cm.message_id = ${messagePk}
      AND (m.sent_at, m.id) >= (f.sent_at, f.id) AND (m.sent_at, m.id) <= (l.sent_at, l.id)`)
  purgeVectorHashes(
    context,
    hashes.map(({ hash }) => hash),
  )
}

/**
 * A conversation's chunks of the current build, and the vectors of `model` that still say what its chunks say:
 * a changed or deleted message leaves its chunk out, so the conversation is described as it is now.
 */
export const conversationVectors = (
  context: StoreContext,
  conversationPk: number,
  model: string,
): { chunks: number; vectors: Float32Array[] } => {
  const rows = context.orm.all<{
    first: number
    last: number
    start: number | null
    end: number | null
    hash: string
    vector: Uint8Array | null
  }>(
    sql`SELECT r.first_message_id AS first, r.last_message_id AS last, r.text_start AS start, r.text_end AS end,
        k.content_hash AS hash, v.vector
      FROM chunks k JOIN chunk_messages r ON r.chunk_id = k.id
      JOIN conversations c ON k.chunkable_type = 'conversation' AND c.id = k.chunkable_id
      JOIN conversation_state s ON s.chat_id = c.chat_id AND s.current_build = c.build
      LEFT JOIN embeddings v ON v.model = ${model} AND v.content_hash = k.content_hash
      WHERE k.chunkable_type = 'conversation' AND k.chunkable_id = ${conversationPk} ORDER BY k.position`,
  )
  const vectors = rows.flatMap(({ first, last, start, end, hash, vector }) =>
    vector &&
    chunkFreshness(context, {
      conversationPk,
      firstMessagePk: first,
      lastMessagePk: last,
      ...(rangeOf(start, end) ? { range: rangeOf(start, end) } : {}),
      hash,
      score: 0,
    }) === "current"
      ? [new Float32Array(vector.buffer.slice(vector.byteOffset, vector.byteOffset + vector.byteLength))]
      : [],
  )
  return { chunks: rows.length, vectors }
}

/**
 * A vector already there for the same model and text is kept: the same text gives the same vector. Each is stored at
 * length one; a zero or non-finite vector is refused.
 */
export const saveVectors = (
  { orm, now, database }: StoreContext,
  model: string,
  dims: number,
  vectors: { hash: string; vector: Float32Array }[],
): void => {
  if (vectors.length === 0) return
  ensureVectorIndex(database, model, dims)
  const at = now()
  for (const { hash, vector: given } of vectors) {
    const vector = unitVector(given)
    orm.run(
      sql`INSERT INTO embeddings (model, content_hash, dims, vector, created_at, updated_at)
        VALUES (${model}, ${hash}, ${dims}, ${Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength)}, ${at}, ${at})
        ON CONFLICT DO NOTHING`,
    )
  }
}

/** The current build's distinct chunk texts, and how many of them have a vector of `model`. */
export const vectorStatus = ({ orm }: StoreContext, chatKey: number, model: string) => {
  const row = orm.get<{ chunks: number; embedded: number }>(
    sql`SELECT count(*) AS chunks, sum(EXISTS (SELECT 1 FROM embeddings v
        WHERE v.model = ${model} AND v.content_hash = k.content_hash)) AS embedded
      FROM (SELECT DISTINCT content_hash FROM (${currentChunks(chatKey)})) k`,
  )
  return { chunks: Number(row?.chunks ?? 0), embedded: Number(row?.embedded ?? 0) }
}

/**
 * Drops the vectors of the chat's conversation and message chunks, or only one model's — but not one a chunk outside
 * the chat still points at: the same text in two chats has one vector. The chunks themselves stay, to be embedded again.
 */
export const clearVectors = ({ orm }: StoreContext, chatKey: number, model: string | undefined): number =>
  orm.all<{ n: number }>(
    sql`WITH mine(id) AS (
        SELECT k.id FROM chunks k JOIN conversations c ON k.chunkable_type = 'conversation' AND c.id = k.chunkable_id
          WHERE c.chat_id = ${chatKey}
        UNION ALL SELECT k.id FROM chunks k JOIN messages m ON k.chunkable_type = 'message' AND m.id = k.chunkable_id
          WHERE m.chat_id = ${chatKey})
      DELETE FROM embeddings
      WHERE ${model === undefined ? sql`1` : sql`model = ${model}`}
        AND content_hash IN (SELECT content_hash FROM chunks WHERE id IN (SELECT id FROM mine))
        AND NOT EXISTS (SELECT 1 FROM chunks o WHERE o.content_hash = embeddings.content_hash
          AND o.id NOT IN (SELECT id FROM mine))
      RETURNING 1 AS n`,
  ).length

export interface NearestChunk {
  conversationPk: number
  firstMessagePk: number
  lastMessagePk: number
  /** The stretch of one long message, when the chunk is a piece of it. */
  range?: TextRange
  hash: string
  score: number
}

/** Rows read per step of a search, so a chat of any size is scanned in bounded memory. */
const SCAN_PAGE = 5_000

export const dot = (query: Float32Array, blob: Uint8Array): number => {
  // A view, not a copy: copying every blob cost more than the scoring itself (cli-testing vector-index).
  const vector =
    blob.byteOffset % 4 === 0
      ? new Float32Array(blob.buffer, blob.byteOffset, blob.byteLength / 4)
      : new Float32Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength))
  let sum = 0
  for (let index = 0; index < query.length; index++) sum += (query[index] as number) * (vector[index] as number)
  return sum
}

/**
 * The conversations of the current builds in scope nearest to `query`, best first: each scored by its
 * best chunk. Vectors are unit length, so the dot product is the cosine (phase 5 E3).
 */
export const nearestChunks = async (
  context: StoreContext,
  accountPk: number,
  filter: {
    chatKey?: number
    model: string
    since?: number
    limit: number
    query: Float32Array
    exclude?: number
    conversations?: string[]
    scope?: "personal" | "work"
    projectId?: number
    before?: number
    personId?: number
    fromOwner?: boolean
  },
): Promise<NearestChunk[]> => {
  const { orm } = context
  const { chatKey, model, since, limit, query, exclude, conversations, scope, projectId, before, personId, fromOwner } =
    filter
  const rows = (page: { after: { conversation: number; ordinal: number } } | { ids: number[] }) =>
    orm.all<{
      id: number
      conversation: number
      ordinal: number
      first: number
      last: number
      start: number | null
      end: number | null
      hash: string
      vector: Uint8Array
    }>(
      // CROSS JOIN keeps the chunks first, so each page walks their key; led by the vectors, SQLite re-read and
      // sorted every one of them per page — 1.3 s against 140 ms at 42k chunks (bench/embeddings/README.md).
      sql`SELECT k.id, k.chunkable_id AS conversation, k.position AS ordinal, r.first_message_id AS first, r.last_message_id AS last,
          r.text_start AS start, r.text_end AS end, k.content_hash AS hash, v.vector FROM chunks k
        CROSS JOIN conversations c ON c.id = k.chunkable_id
        JOIN chunk_messages r ON r.chunk_id = k.id
        JOIN conversation_state s ON s.chat_id = c.chat_id AND s.current_build = c.build
        JOIN chats ch ON ch.id = c.chat_id
        JOIN embeddings v ON v.model = ${model} AND v.content_hash = k.content_hash
        WHERE k.chunkable_type = 'conversation' AND ch.account_id = ${accountPk}
          ${scope === undefined ? sql`` : sql`AND k.scope=${scope}`}
          ${projectId === undefined ? sql`` : sql`AND k.project_id=${projectId}`}
          ${before === undefined ? sql`` : sql`AND k.occurred_at < ${before}`}
          ${personId === undefined ? sql`` : sql`AND EXISTS (SELECT 1 FROM conversation_messages pcm JOIN messages pm ON pm.id=pcm.message_id JOIN identity_links pil ON pil.identity_id=pm.sender_identity_id WHERE pcm.conversation_id=c.id AND pil.person_id=${personId})`}
          ${fromOwner ? sql`AND EXISTS (SELECT 1 FROM conversation_messages om JOIN messages m ON m.id = om.message_id WHERE om.conversation_id = c.id AND m.outgoing = 1 AND m.id BETWEEN r.first_message_id AND r.last_message_id)` : sql``}
          ${chatKey === undefined ? sql`AND ch.searchable = 1` : sql`AND c.chat_id = ${chatKey}`}
          ${since === undefined ? sql`` : sql`AND k.occurred_at >= ${since}`}
          ${exclude === undefined ? sql`` : sql`AND c.id <> ${exclude}`}
          ${conversations === undefined ? sql`` : sql`AND c.id IN (SELECT value FROM json_each(${JSON.stringify(conversations)}))`}
          ${
            "ids" in page
              ? sql`AND k.id IN (SELECT value FROM json_each(${JSON.stringify(page.ids)}))
                  ORDER BY k.chunkable_id, k.position`
              : sql`AND (k.chunkable_id, k.position) > (${page.after.conversation}, ${page.after.ordinal})
                  ORDER BY k.chunkable_id, k.position LIMIT ${SCAN_PAGE}`
          }`,
    )
  const keepBest = (best: Map<number, NearestChunk & { id: number }>, row: ReturnType<typeof rows>[number]) => {
    const score = dot(query, row.vector)
    const held = best.get(row.conversation)
    if (held && score <= held.score) return
    const range = rangeOf(row.start, row.end)
    best.set(row.conversation, {
      id: row.id,
      conversationPk: row.conversation,
      firstMessagePk: row.first,
      lastMessagePk: row.last,
      ...(range ? { range } : {}),
      hash: row.hash,
      score,
    })
  }
  // Stable, so equal scores keep the scan's order, by conversation.
  const ranked = (found: (NearestChunk & { id: number })[]) => found.sort((a, b) => b.score - a.score).slice(0, limit)
  const plain = (found: (NearestChunk & { id: number })[]) => found.map(({ id: _, ...chunk }) => chunk)
  // The index has no person, project, scope or conversation list; with one of those the scan stays.
  const indexable =
    personId === undefined &&
    projectId === undefined &&
    scope === undefined &&
    conversations === undefined &&
    !fromOwner
  const indexed =
    indexable &&
    (await searchVectors(
      context.database,
      model,
      {
        kind: "conversation",
        account: accountPk,
        ...(chatKey === undefined ? {} : { chat: chatKey }),
        ...(since === undefined ? {} : { since }),
        ...(before === undefined ? {} : { before }),
      },
      query,
      limit,
      (candidates) => {
        const hashes = new Map(candidates.map(({ id, hash }) => [id, hash]))
        const best = new Map<number, NearestChunk & { id: number }>()
        for (const row of rows({ ids: [...hashes.keys()] })) if (hashes.get(row.id) === row.hash) keepBest(best, row)
        const results = ranked([...best.values()])
        return { results, best: results.map(({ id }) => id) }
      },
      chatKey === undefined,
    ))
  if (indexed) return plain(indexed)
  if (fromOwner) {
    // The owner's chunks are few: find them by the owner's messages, then score only those. The owner's own identity
    // (the account's provider and id) leads, through the sender index: led by the chunks, SQLite read every message
    // row of the account (0.7 GB, 17 s from a cold disk on a 954k-message store). An owner with no identity yet falls
    // back to that.
    const owned = (byIdentity: boolean) =>
      orm
        .all<{ id: number }>(
          sql`SELECT DISTINCT k.id FROM messages m
            CROSS JOIN conversation_messages om ON om.message_id = m.id
            CROSS JOIN conversations c ON c.id = om.conversation_id
            JOIN conversation_state s ON s.chat_id = c.chat_id AND s.current_build = c.build
            JOIN chats ch ON ch.id = c.chat_id
            CROSS JOIN chunks k ON k.chunkable_type = 'conversation' AND k.chunkable_id = c.id
            CROSS JOIN chunk_messages r ON r.chunk_id = k.id AND m.id BETWEEN r.first_message_id AND r.last_message_id
            WHERE m.outgoing = 1 AND ch.account_id = ${accountPk}
              ${
                byIdentity
                  ? sql`AND m.sender_identity_id IN (SELECT i.id FROM identities i JOIN accounts a
                      ON a.provider = i.provider AND a.external_id = i.external_id WHERE a.id = ${accountPk})`
                  : sql``
              }
              ${chatKey === undefined ? sql`AND ch.searchable = 1` : sql`AND c.chat_id = ${chatKey}`}`,
        )
        .map(({ id }) => id)
    const found = owned(true)
    const ids = found.length ? found : owned(false)
    const best = new Map<number, NearestChunk & { id: number }>()
    for (const row of rows({ ids })) keepBest(best, row)
    return plain(ranked([...best.values()]))
  }
  const best = new Map<number, NearestChunk & { id: number }>()
  let after = { conversation: 0, ordinal: -1 }
  for (;;) {
    const page = rows({ after })
    for (const row of page) keepBest(best, row)
    const last = page.at(-1)
    if (!last || page.length < SCAN_PAGE) break
    after = { conversation: last.conversation, ordinal: last.ordinal }
  }
  return plain(ranked([...best.values()]))
}

const hasVectorOf = (models: ReturnType<typeof sql>) => sql`EXISTS (SELECT 1 FROM chunks k
    JOIN conversations c ON k.chunkable_type = 'conversation' AND c.id = k.chunkable_id
    JOIN conversation_state s ON s.chat_id = c.chat_id AND s.current_build = c.build
    JOIN embeddings v ON v.model ${models} AND v.content_hash = k.content_hash
    WHERE c.chat_id = ch.id)`

/** Chats in scope whose current build has vectors of another model and none of `model`: a search with it skips them. */
export const embeddedOnlyElsewhere = (
  { orm }: StoreContext,
  accountPk: number,
  { chatKey, model }: { chatKey?: number; model: string },
): string[] => {
  const others = orm
    .all<{ model: string }>(sql`SELECT DISTINCT model FROM embeddings WHERE model <> ${model}`)
    .map((row) => sql`${row.model}`)
  if (others.length === 0) return []
  return orm
    .all<{ id: string }>(
      sql`SELECT ch.external_id AS id FROM chats ch
        WHERE ch.account_id = ${accountPk} ${chatKey === undefined ? sql`AND ch.searchable = 1` : sql`AND ch.id = ${chatKey}`}
          AND ${hasVectorOf(sql`IN (${sql.join(others, sql`, `)})`)}
          AND NOT ${hasVectorOf(sql`= ${model}`)}
        ORDER BY ch.external_id`,
    )
    .map(({ id }) => id)
}

/** The messenger's ids of these messages, by pk. */
export const messageIds = ({ orm }: StoreContext, pks: number[]): Map<number, string> =>
  new Map(
    pks.length === 0
      ? []
      : orm
          .all<{ pk: number; id: string }>(
            sql`SELECT id AS pk, external_id AS id FROM messages WHERE id IN (${sql.join(
              pks.map((pk) => sql`${pk}`),
              sql`, `,
            )})`,
          )
          .map(({ pk, id }) => [pk, id]),
  )

/** Chats of the account whose conversations were ever built, or started to be. */
export const builtChats = (
  { orm }: StoreContext,
  accountPk: number,
  searchableOnly = false,
): { chatKey: number; id: string }[] =>
  orm.all<{ chatKey: number; id: string }>(
    sql`SELECT ch.id AS chatKey, ch.external_id AS id FROM conversation_state s JOIN chats ch ON ch.id = s.chat_id
      WHERE ch.account_id = ${accountPk} ${searchableOnly ? sql`AND ch.searchable = 1` : sql``} ORDER BY ch.external_id`,
  )

/**
 * Group and direct-message chats of the account with stored messages and no build ever started: the groups first,
 * then the dialogs, each by newest message. Channels stay out: they would flood a run.
 */
export const unbuiltGroups = ({ orm }: StoreContext, accountPk: number): string[] =>
  orm
    .all<{ id: string }>(
      sql`SELECT ch.external_id AS id FROM chats ch
        WHERE ch.account_id = ${accountPk} AND ch.kind IN ('group', 'dialog')
          AND NOT EXISTS (SELECT 1 FROM conversation_state s WHERE s.chat_id = ch.id)
          AND EXISTS (SELECT 1 FROM messages m WHERE m.chat_id = ch.id AND m.deleted_at IS NULL)
        ORDER BY ch.kind = 'group' DESC,
          (SELECT max(m.sent_at) FROM messages m WHERE m.chat_id = ch.id) DESC, ch.external_id`,
    )
    .map(({ id }) => id)

/**
 * What the chat's current build has not seen, and its chunks for `model`. Membership is exact for new and
 * deleted messages; an edit is known only by its revision's time, so one in the build's first millisecond
 * counts as pending. A changed sender name leaves no trace and is not counted.
 */
type Counts = {
  new: number
  edited: number
  deleted: number
  chunks: number
  embedded: number
  current: number
  stale: number
}

/**
 * A built chat's readiness for one model. The counts read every message and chunk of the chat, a second or more in a
 * large group, so they are kept in `conversation_readiness` once counted; triggers drop the row when they change.
 */
export const readiness = (context: StoreContext, chatKey: number, model: string, counted: Counted[]) => {
  const { orm } = context
  const state = orm.get<{ builtAt: number | null; algorithmVersion: number | null; build: number | null }>(
    sql`SELECT built_at AS builtAt, algorithm_version AS algorithmVersion, current_build AS build
      FROM conversation_state WHERE chat_id = ${chatKey}`,
  )
  if (!state || state.builtAt === null || state.build === null) return undefined
  const { builtAt, build } = state
  const saved = orm.get<Counts>(
    sql`SELECT new_count AS new, edited_count AS edited, deleted_count AS deleted, chunks,
        embedded_count AS embedded, current, stale FROM conversation_readiness
      WHERE chat_id = ${chatKey} AND model = ${model}`,
  )
  const counts = saved ?? countReadiness(context, chatKey, model, builtAt, build)
  if (!saved) counted.push({ chatKey, counts })
  return {
    builtAt,
    algorithmVersion: state.algorithmVersion,
    pending: { new: counts.new, edited: counts.edited, deleted: counts.deleted },
    vectors: {
      chunks: counts.chunks,
      embedded: counts.embedded,
      current: counts.current,
      stale: counts.stale,
      missing: counts.chunks - counts.current - counts.stale,
    },
  }
}

type Counted = { chatKey: number; counts: Counts }

/** The commits other connections made to the file so far; equal twice means nothing changed in between. */
export const dataVersion = ({ database }: StoreContext): number =>
  Number(Object.values(database.prepare("PRAGMA data_version").get() ?? {})[0])

/**
 * Keeps what `readiness` counted, in one write. Skipped, never waited for, when another process holds the write lock
 * or committed anything since `since`: the counts may then be out of date, and the next search counts them again.
 */
export const saveReadiness = (context: StoreContext, model: string, counted: Counted[], since: number) => {
  const { database } = context
  if (counted.length === 0 || isQueryOnly(database)) return
  const timeout = Number(database.prepare("PRAGMA busy_timeout").get()?.timeout ?? 0)
  database.exec("PRAGMA busy_timeout = 0")
  try {
    database.exec("BEGIN IMMEDIATE")
  } catch (error) {
    if (isBusy(error)) return
    throw error
  } finally {
    database.exec(`PRAGMA busy_timeout = ${timeout}`)
  }
  try {
    if (dataVersion(context) === since) {
      const insert = database.prepare(
        `INSERT OR REPLACE INTO conversation_readiness
          (chat_id, model, new_count, edited_count, deleted_count, chunks, embedded_count, current, stale, counted_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      const at = Date.now()
      for (const { chatKey, counts: c } of counted)
        insert.run(chatKey, model, c.new, c.edited, c.deleted, c.chunks, c.embedded, c.current, c.stale, at)
    }
    database.exec("COMMIT")
  } catch (error) {
    rollBack(database)
    throw error
  }
}

const countReadiness = (
  { orm }: StoreContext,
  chatKey: number,
  model: string,
  builtAt: number,
  build: number,
): Counts => {
  const member = (pk: SQL) => sql`EXISTS (SELECT 1 FROM conversation_messages cm
    JOIN conversations c ON c.id = cm.conversation_id WHERE cm.message_id = ${pk} AND c.build = ${build})`
  const editedSince = (pk: SQL) =>
    sql`EXISTS (SELECT 1 FROM message_revisions r WHERE r.message_id = ${pk} AND r.created_at >= ${builtAt})`
  const pending = orm.get<{ new: number; edited: number; deleted: number }>(
    sql`SELECT
        sum(m.deleted_at IS NULL AND NOT ${member(sql`m.id`)}) AS new,
        sum(m.deleted_at IS NULL AND ${editedSince(sql`m.id`)} AND ${member(sql`m.id`)}) AS edited,
        sum(m.deleted_at IS NOT NULL AND ${member(sql`m.id`)}) AS deleted
      FROM messages m WHERE m.chat_id = ${chatKey}`,
  )
  const vectors = orm.get<{ chunks: number; embedded: number; current: number; stale: number }>(
    sql`WITH changed AS (SELECT m.id, m.sent_at, cm.conversation_id FROM messages m
          JOIN conversation_messages cm ON cm.message_id = m.id
          JOIN conversations c ON c.id = cm.conversation_id AND c.build = ${build}
          WHERE m.chat_id = ${chatKey} AND (m.deleted_at IS NOT NULL OR ${editedSince(sql`m.id`)})),
        stale AS (SELECT DISTINCT k.content_hash AS hash FROM changed g
          CROSS JOIN chunks k ON k.chunkable_type = 'conversation' AND k.chunkable_id = g.conversation_id
          JOIN chunk_messages r ON r.chunk_id = k.id
          JOIN messages f ON f.id = r.first_message_id JOIN messages l ON l.id = r.last_message_id
          WHERE (g.sent_at, g.id) >= (f.sent_at, f.id) AND (g.sent_at, g.id) <= (l.sent_at, l.id)),
        hashes AS (SELECT DISTINCT h.content_hash AS hash,
            EXISTS (SELECT 1 FROM embeddings v WHERE v.model = ${model} AND v.content_hash = h.content_hash) AS vector,
            h.content_hash IN (SELECT hash FROM stale) AS stale
          FROM (${currentChunks(chatKey)}) h)
      SELECT count(*) AS chunks, sum(vector) AS embedded, sum(vector AND NOT stale) AS current, sum(stale) AS stale
      FROM hashes`,
  )
  return {
    new: Number(pending?.new ?? 0),
    edited: Number(pending?.edited ?? 0),
    deleted: Number(pending?.deleted ?? 0),
    chunks: Number(vectors?.chunks ?? 0),
    embedded: Number(vectors?.embedded ?? 0),
    current: Number(vectors?.current ?? 0),
    stale: Number(vectors?.stale ?? 0),
  }
}

/**
 * `from`'s vectors of texts some chunk still holds, and how many of those `to` lacks. Counted by text, not by totals:
 * new chunks get only `to`'s vectors, and a vector left behind by a deleted chunk must not hold a move open. With
 * `first`, stops at the first one left, for a search that only asks whether the move is done.
 */
export const vectorsToMove = (
  { orm }: StoreContext,
  from: string,
  to: string,
  { first = false } = {},
): { total: number; left: number } => {
  const held = sql`FROM embeddings o WHERE o.model = ${from}
    AND EXISTS (SELECT 1 FROM chunks k WHERE k.content_hash = o.content_hash)`
  const lacking = sql`AND NOT EXISTS (SELECT 1 FROM embeddings n WHERE n.model = ${to} AND n.content_hash = o.content_hash)`
  if (first) {
    const left = orm.get<{ n: number }>(sql`SELECT 1 AS n ${held} ${lacking} LIMIT 1`) ? 1 : 0
    return { total: left, left }
  }
  const row = orm.get<{ total: number; left: number }>(
    sql`SELECT count(*) AS total, count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM embeddings n
      WHERE n.model = ${to} AND n.content_hash = o.content_hash)) AS left ${held}`,
  )
  return { total: Number(row?.total ?? 0), left: Number(row?.left ?? 0) }
}

/** The primary key starts with `model`, so each count reads only that model's rows. */
export const vectorCounts = ({ orm }: StoreContext, models: string[]): Map<string, number> =>
  new Map(
    models.map((model) => [
      model,
      Number(orm.get<{ n: number }>(sql`SELECT count(*) AS n FROM embeddings WHERE model = ${model}`)?.n ?? 0),
    ]),
  )
