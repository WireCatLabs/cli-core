import { CHUNK_CHARS, chunkHash } from "../../conversations/chunks.js"
import { moneyLabel } from "../../domain/money.js"
import type { CacheDatabase } from "../driver.js"
import { dropGoneChunks } from "./gone-chunks.js"
import type { StoreContext } from "./open.js"
import { write } from "./transaction.js"
import { dropUnusedVectors } from "./vector-index.js"
import { searchPartitions } from "./vector-search.js"
import { dot, saveVectors } from "./vectors.js"

/** The kinds of the owner's records embedded whole, one chunk each, and their `chunks.chunkable_type`. */
export const RECORD_CHUNK_TYPES = {
  payment: "payment",
  transaction: "financial_transaction",
  task: "task",
  person: "person",
} as const
export type ChunkedRecordKind = keyof typeof RECORD_CHUNK_TYPES

export interface RecordToEmbed {
  kind: ChunkedRecordKind
  id: number
  text: string
  hash: string
  occurredAt: number
}

export interface NearestRecord {
  kind: ChunkedRecordKind
  id: number
  score: number
}

type Row = Record<string, unknown>

const party = (kind: string, id: string, as: string) =>
  `LEFT JOIN persons ${as}p ON ${kind} = 'person' AND ${as}p.id = ${id} ` +
  `LEFT JOIN organizations ${as}o ON ${kind} = 'organization' AND ${as}o.id = ${id} ` +
  `LEFT JOIN projects ${as}j ON ${kind} = 'project' AND ${as}j.id = ${id}`
const partyName = (as: string) => `coalesce(${as}p.name, ${as}o.name, ${as}j.name)`

/** What each kind's chunk is cut from; a row that is not here has no chunk. */
const LIVE: Record<ChunkedRecordKind, string> = {
  payment:
    "SELECT x.id, x.direction, x.amount, x.currency, x.payment_date AS dated, x.reference, x.updated_at, " +
    `${partyName("r")} AS payer, ${partyName("e")} AS payee FROM payments x ` +
    `${party("x.payer_type", "x.payer_id", "r")} ${party("x.payee_type", "x.payee_id", "e")} ` +
    "WHERE x.deleted_at IS NULL AND x.review <> 'rejected'",
  transaction:
    "SELECT x.id, x.direction, x.amount, x.currency, x.status, x.statement_date AS dated, x.booked_date, " +
    "x.description, x.counterparty_name, x.reference, x.updated_at, w.name AS wallet FROM financial_transactions x " +
    "LEFT JOIN financial_accounts w ON w.id = x.financial_account_id " +
    "WHERE x.deleted_at IS NULL AND x.review <> 'rejected'",
  task:
    "SELECT x.id, x.key, x.title, x.description, x.type, x.status, x.due_at, x.close_reason, x.updated_at, " +
    "(SELECT group_concat(n.body, char(10)) FROM notes n WHERE n.notable_type = 'task' AND n.notable_id = x.id " +
    "AND n.deleted_at IS NULL) AS comments FROM tasks x WHERE x.deleted_at IS NULL",
  person:
    "SELECT x.id, x.name, x.kind, x.updated_at, " +
    "(SELECT group_concat(DISTINCT a.name) FROM aliases a WHERE a.aliasable_type = 'person' AND a.aliasable_id = x.id " +
    "AND a.name <> coalesce(x.name, '')) AS aliases, " +
    "(SELECT group_concat(DISTINCT coalesce(o.name, '') || CASE WHEN l.role IS NULL THEN '' ELSE ' (' || l.role || ')' END) " +
    "FROM links l JOIN organizations o ON o.id = l.to_id WHERE l.from_type = 'person' AND l.from_id = x.id " +
    "AND l.to_type = 'organization' AND l.kind = 'member-of' AND l.confirmed = 1 AND l.deleted_at IS NULL) AS works, " +
    "(SELECT group_concat(DISTINCT i.email) FROM identity_links il JOIN identities i ON i.id = il.identity_id " +
    "WHERE il.person_id = x.id AND i.email IS NOT NULL) AS emails, " +
    "(SELECT group_concat(DISTINCT i.phone) FROM identity_links il JOIN identities i ON i.id = il.identity_id " +
    "WHERE il.person_id = x.id AND i.phone IS NOT NULL) AS phones, " +
    "(SELECT group_concat(DISTINCT i.description) FROM identity_links il JOIN identities i ON i.id = il.identity_id " +
    "WHERE il.person_id = x.id AND i.description IS NOT NULL) AS about, " +
    "(SELECT group_concat(DISTINCT t.name) FROM taggings g JOIN canonical_tags t ON t.id = g.tag_id " +
    "WHERE g.taggable_type = 'person' AND g.taggable_id = x.id) AS tags, " +
    "(SELECT group_concat(n.body, char(10)) FROM notes n WHERE n.notable_type = 'person' AND n.notable_id = x.id " +
    "AND n.deleted_at IS NULL) AS notes FROM persons x WHERE x.owner = 0 AND x.name IS NOT NULL",
}

const LIVE_IDS: Record<ChunkedRecordKind, string> = {
  payment: "SELECT id FROM payments WHERE deleted_at IS NULL AND review <> 'rejected'",
  transaction: "SELECT id FROM financial_transactions WHERE deleted_at IS NULL AND review <> 'rejected'",
  task: "SELECT id FROM tasks WHERE deleted_at IS NULL",
  person: "SELECT id FROM persons WHERE owner = 0 AND name IS NOT NULL",
}

/** The same rows as `LIVE_IDS`, asked of one chunk `k`: a lookup by key rather than a list of every live id. */
const LIVE_OWNER: Record<ChunkedRecordKind, string> = {
  payment: "SELECT 1 FROM payments x WHERE x.id = k.chunkable_id AND x.deleted_at IS NULL AND x.review <> 'rejected'",
  transaction:
    "SELECT 1 FROM financial_transactions x WHERE x.id = k.chunkable_id AND x.deleted_at IS NULL AND x.review <> 'rejected'",
  task: "SELECT 1 FROM tasks x WHERE x.id = k.chunkable_id AND x.deleted_at IS NULL",
  person: "SELECT 1 FROM persons x WHERE x.id = k.chunkable_id AND x.owner = 0 AND x.name IS NOT NULL",
}

const KINDS = Object.keys(RECORD_CHUNK_TYPES) as ChunkedRecordKind[]

const given = (value: unknown): string | undefined =>
  value == null || String(value).trim() === "" ? undefined : String(value).trim()

const amountOf = (row: Row) => {
  const units = Number(row.amount)
  return Number.isFinite(units) && row.currency != null ? moneyLabel(units, String(row.currency)) : undefined
}

const dayOf = (at: unknown) => (at == null ? undefined : new Date(Number(at)).toISOString().slice(0, 10))

/** A record as it is embedded: its kind's word first, so a question naming a payment or a task leans to it. */
const textOf = (kind: ChunkedRecordKind, row: Row): string => {
  const lines =
    kind === "payment"
      ? [
          row.direction === "in"
            ? `Payment received${given(row.payer) ? ` from ${given(row.payer)}` : ""}`
            : `Payment made${given(row.payee) ? ` to ${given(row.payee)}` : ""}`,
          amountOf(row),
          given(row.dated),
          given(row.reference),
        ]
      : kind === "transaction"
        ? [
            `${row.direction === "in" ? "Money in" : "Money out"}${given(row.wallet) ? ` · ${given(row.wallet)}` : ""}`,
            given(row.description),
            given(row.counterparty_name),
            amountOf(row),
            given(row.dated),
            given(row.booked_date) === given(row.dated) ? undefined : given(row.booked_date),
            given(row.status),
            given(row.reference),
          ]
        : kind === "person"
          ? [
              `${row.kind === "organization" ? "Contact" : "Person"}: ${given(row.name) ?? ""}`,
              given(row.aliases) && `Also called ${given(row.aliases)}`,
              given(row.works) && `Works at ${given(row.works)}`,
              given(row.about),
              given(row.emails),
              given(row.phones),
              given(row.tags) && `Tags: ${given(row.tags)}`,
              given(row.notes),
            ]
          : [
              `Task ${given(row.key) ?? ""}: ${given(row.title) ?? ""}`,
              [given(row.type), given(row.status), row.due_at == null ? undefined : `due ${dayOf(row.due_at)}`]
                .filter(Boolean)
                .join(" · "),
              given(row.description),
              given(row.close_reason),
              given(row.comments),
            ]
  return lines
    .filter((line): line is string => Boolean(line))
    .join("\n")
    .slice(0, CHUNK_CHARS)
}

const occurredOf = (kind: ChunkedRecordKind, row: Row): number => {
  if (kind !== "task" && typeof row.dated === "string") {
    const at = Date.parse(`${row.dated}T12:00:00.000Z`)
    if (!Number.isNaN(at)) return at
  }
  return Number(row.updated_at)
}

/**
 * Drops the chunks of records gone, deleted or rejected, with the vectors nothing else uses. No trigger does it: these
 * chunks are cut when they are embedded.
 */
const dropGone = (database: CacheDatabase): void => {
  for (const kind of KINDS)
    dropGoneChunks(database, { type: RECORD_CHUNK_TYPES[kind], live: `EXISTS (${LIVE_OWNER[kind]})` })
}

/**
 * The live records whose chunk is missing, older than their text, or has no vector of `model`: at most `limit`, and
 * how many there are in all. Gone records lose their chunks first.
 */
export const recordsToEmbed = (
  context: StoreContext,
  model: string,
  limit: number,
): { items: RecordToEmbed[]; total: number } => {
  const { database } = context
  dropGone(database)
  const items: RecordToEmbed[] = []
  let total = 0
  for (const kind of KINDS) {
    const held = new Map(
      database
        .prepare(
          "SELECT k.chunkable_id AS id, k.content_hash AS hash, EXISTS (SELECT 1 FROM embeddings v " +
            "WHERE v.model = ? AND v.content_hash = k.content_hash) AS embedded FROM chunks k " +
            "WHERE k.chunkable_type = ? AND k.position = 0",
        )
        .all(model, RECORD_CHUNK_TYPES[kind])
        .map((row) => [Number(row.id), { hash: String(row.hash), embedded: Number(row.embedded) === 1 }]),
    )
    for (const row of database.prepare(LIVE[kind]).all()) {
      const text = textOf(kind, row)
      if (!text) continue
      const hash = chunkHash(text)
      const id = Number(row.id)
      const stored = held.get(id)
      if (stored?.hash === hash && stored.embedded) continue
      total++
      if (items.length < limit) items.push({ kind, id, text, hash, occurredAt: occurredOf(kind, row) })
    }
  }
  return { items, total }
}

/** Keeps each record's vector of `model` and makes its hash the record's one chunk, in one write. */
export const saveRecordVectors = (
  context: StoreContext,
  model: string,
  dims: number,
  records: (Omit<RecordToEmbed, "text"> & { length: number; vector: Float32Array })[],
): void => {
  const { database, now } = context
  write(database, () => {
    saveVectors(
      context,
      model,
      dims,
      records.map(({ hash, vector }) => ({ hash, vector })),
    )
    const at = now()
    const old = database.prepare(
      "SELECT content_hash AS hash FROM chunks WHERE chunkable_type = ? AND chunkable_id = ? AND position = 0",
    )
    const drop = database.prepare("DELETE FROM chunks WHERE chunkable_type = ? AND chunkable_id = ?")
    const insert = database.prepare(
      "INSERT INTO chunks (chunkable_type, chunkable_id, position, start_offset, end_offset, content_hash, scope, " +
        "account_id, occurred_at, created_at, updated_at) VALUES (?, ?, 0, 0, ?, ?, NULL, NULL, ?, ?, ?)",
    )
    const released: string[] = []
    for (const { kind, id, hash, length, occurredAt } of records) {
      const type = RECORD_CHUNK_TYPES[kind]
      const held = old.get(type, id)
      if (held?.hash === hash) continue
      if (held) released.push(String(held.hash))
      drop.run(type, id)
      insert.run(type, id, length, hash, occurredAt, at, at)
    }
    dropUnusedVectors(database, released)
  })
}

/** Whether any record of these kinds has a vector of `model`. */
export const hasRecordVectors = (
  { database }: StoreContext,
  model: string,
  kinds: readonly ChunkedRecordKind[],
): boolean =>
  kinds.some(
    (kind) =>
      database
        .prepare(
          "SELECT 1 FROM chunks k JOIN embeddings v ON v.model = ? AND v.content_hash = k.content_hash " +
            "WHERE k.chunkable_type = ? LIMIT 1",
        )
        .get(model, RECORD_CHUNK_TYPES[kind]) !== undefined,
  )

/**
 * The live records of these kinds nearest to `query` by their vector of `model`, best first. Their chunks have no
 * account, so each kind is one partition of the index.
 */
export const nearestRecords = async (
  { database }: StoreContext,
  model: string,
  query: Float32Array,
  { kinds, limit }: { kinds: readonly ChunkedRecordKind[]; limit: number },
): Promise<NearestRecord[]> => {
  const statement = (kind: ChunkedRecordKind, picked: boolean) =>
    database.prepare(
      "SELECT k.id AS chunk, k.content_hash AS hash, k.chunkable_id AS id, v.vector FROM chunks k " +
        "JOIN embeddings v ON v.model = ? AND v.content_hash = k.content_hash " +
        "WHERE k.chunkable_type = ? AND k.position = 0 " +
        (picked
          ? `AND k.id IN (SELECT value FROM json_each(?)) AND EXISTS (${LIVE_OWNER[kind]}) ORDER BY k.id`
          : `AND k.chunkable_id IN (${LIVE_IDS[kind]})`),
    )
  const candidates = new Map(kinds.map((kind) => [kind, statement(kind, true)]))
  const rows = (kind: ChunkedRecordKind, ids?: number[]) =>
    ids
      ? (candidates.get(kind) ?? statement(kind, true)).all(model, RECORD_CHUNK_TYPES[kind], JSON.stringify(ids))
      : statement(kind, false).all(model, RECORD_CHUNK_TYPES[kind])
  const scored = (kind: ChunkedRecordKind, found: Record<string, unknown>[]) =>
    found.map((row) => ({
      kind,
      id: Number(row.id),
      chunk: Number(row.chunk),
      score: dot(query, row.vector as Uint8Array),
    }))
  const byScore = <T extends { score: number }>(found: T[]) => found.sort((a, b) => b.score - a.score).slice(0, limit)
  const found: NearestRecord[] = []
  for (const kind of kinds) {
    const indexed = await searchPartitions(
      database,
      model,
      [RECORD_CHUNK_TYPES[kind]],
      query,
      limit,
      (near) => {
        const hashes = new Map(near.map(({ id, hash }) => [id, hash]))
        const results = byScore(
          scored(
            kind,
            rows(kind, [...hashes.keys()]).filter((row) => hashes.get(Number(row.chunk)) === row.hash),
          ),
        )
        return { results, best: results.map(({ chunk }) => chunk) }
      },
      [0],
    )
    for (const { chunk: _, ...hit } of indexed ?? scored(kind, rows(kind))) found.push(hit)
  }
  return byScore(found)
}
