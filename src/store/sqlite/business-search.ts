import type { ListResult } from "@wirecat/cli-base/standards"
import { BUSINESS_KINDS, type BusinessKind } from "../../domain/business.js"
import { fold } from "../normalize.js"
import type { AccountKey } from "../types.js"
import type { StoreContext } from "./open.js"
import {
  type ChunkedRecordKind,
  hasRecordVectors,
  type NearestRecord,
  nearestRecords,
  type RecordToEmbed,
  recordsToEmbed,
  saveRecordVectors,
} from "./record-chunks.js"
import { pageOfRows } from "./rows-page.js"
import { TITLE_PIECE_LETTERS } from "./title-trigrams.js"

/** The most rows one `find` answers: a `search all` page read as deep as its offset allows, and one more. */
export const BUSINESS_FIND_MAX = 2001

export interface BusinessSearch {
  /** Words of a number or a name, each matched at the start of a word in any letter case; a word may be a phrase. */
  words: string[]
  /** A row holding any of the words matches, those holding more first; otherwise every word is needed. */
  anyWord?: boolean
  /** A row holding any of these, as a word or a word's start, is left out. */
  without?: string[]
  /** Only what imports of these accounts made; absent, every import's and the owner's own. */
  accounts?: AccountKey[]
  /** 1–`BUSINESS_FIND_MAX`, 100 by default. */
  limit?: number
}

/** The source record an import made the entity from. */
export interface BusinessSource {
  provider: string
  account: string
  externalId: string
}

export interface BusinessHit {
  kind: BusinessKind
  ref: string
  /** A product's or a wallet's has no review and reads `confirmed`; rejected rows are never found. */
  review: "proposed" | "confirmed"
  /** The import provider of a row an import made; absent for the owner's or an agent's. */
  imported?: string
  /** The one record that names the row's account: the oldest live one, else the oldest deleted one. */
  source?: BusinessSource
  /** The numbers and names it was found by, one line. */
  text: string
  /** Epoch ms. */
  updatedAt: number
  /** The day it happened (`YYYY-MM-DD`): a statement line's, an invoice's issue, a payment's, an order's, a signing. */
  date?: string
}

/**
 * Invoices and their lines, payments, orders and their lines, contracts, subscriptions, products, wallets and the
 * statement lines of wallets, found by their numbers, names and descriptions.
 */
export interface BusinessSearchStore {
  find(search: BusinessSearch): Promise<ListResult<BusinessHit>>
  /** Every account with a live record of a row the lane reads. */
  accounts(): Promise<AccountKey[]>
  /** The rows of these refs (`payment:…`, `transaction:…`) as `find` gives them, in the order asked; gone ones left out. */
  hits(refs: readonly string[]): Promise<BusinessHit[]>
  /** Payments, statement lines and tasks without a current vector of `model`: at most `limit`, and how many in all. */
  recordsToEmbed(model: string, limit: number): Promise<{ items: RecordToEmbed[]; total: number }>
  /** Keeps each record's vector of `model` and makes its hash the record's chunk. */
  saveRecordVectors(
    model: string,
    dims: number,
    records: (Omit<RecordToEmbed, "text"> & { length: number; vector: Float32Array })[],
  ): Promise<void>
  /** Whether any record of these kinds has a vector of `model`. */
  hasRecordVectors(model: string, kinds: readonly ChunkedRecordKind[]): Promise<boolean>
  /** The live records of these kinds nearest to `query` by their vector of `model`, best first. */
  nearestRecords(
    model: string,
    query: Float32Array,
    options: { kinds: readonly ChunkedRecordKind[]; limit: number },
  ): Promise<NearestRecord[]>
  /** Live tasks, or those of `ids`, as a search lane shows them. */
  tasks(ids?: readonly number[]): Promise<TaskHit[]>
}

export interface TaskHit {
  id: number
  /** `task:<key>`, or the task's package id. */
  ref: string
  key: string
  title: string
  status: string
  description: string | null
  /** Epoch ms. */
  updatedAt: number
}

const party = (kind: string, id: string, as: string) =>
  `LEFT JOIN persons ${as}p ON ${kind} = 'person' AND ${as}p.id = ${id} AND ${as}p.owner = 0 ` +
  `LEFT JOIN organizations ${as}o ON ${kind} = 'organization' AND ${as}o.id = ${id} ` +
  `LEFT JOIN projects ${as}j ON ${kind} = 'project' AND ${as}j.id = ${id}`
const partyName = (as: string) => `coalesce(${as}p.name, ${as}o.name, ${as}j.name)`

const LIVE = "x.deleted_at IS NULL"
const DECIDED = `${LIVE} AND x.review <> 'rejected'`

/** Each kind's searched text as columns `f1…`; a `NULL` column is left out. */
const SEARCHED: Record<BusinessKind, string> = {
  invoice:
    `SELECT x.id, x.review, x.source, x.updated_at, x.issue_date AS dated, x.number AS f1, ${partyName("c")} AS f2, ` +
    "(SELECT group_concat(description, char(10)) FROM invoice_lines WHERE invoice_id = x.id) AS f3 FROM invoices x " +
    `${party("x.counterparty_type", "x.counterparty_id", "c")} WHERE ${DECIDED}`,
  payment:
    "SELECT x.id, x.review, x.source, x.updated_at, x.payment_date AS dated, x.reference AS f1, " +
    `${partyName("r")} AS f2, ${partyName("e")} AS f3 FROM payments x ` +
    `${party("x.payer_type", "x.payer_id", "r")} ${party("x.payee_type", "x.payee_id", "e")} WHERE ${DECIDED}`,
  order:
    "SELECT x.id, x.review, x.source, x.updated_at, x.order_date AS dated, x.number AS f1, x.supplier_name AS f2, " +
    "(SELECT group_concat(description, char(10)) FROM order_lines WHERE order_id = x.id) AS f3 " +
    `FROM orders x WHERE ${DECIDED}`,
  contract:
    "SELECT x.id, x.review, x.source, x.updated_at, x.signed_date AS dated, x.name AS f1, x.number AS f2 " +
    "FROM contracts x " +
    `WHERE ${DECIDED}`,
  subscription: `SELECT x.id, x.review, x.source, x.updated_at, x.name AS f1 FROM subscriptions x WHERE ${DECIDED}`,
  product:
    "SELECT x.id, 'confirmed' AS review, x.source, x.updated_at, x.name AS f1, x.sku AS f2 FROM catalog_items x " +
    `WHERE ${LIVE}`,
  wallet:
    "SELECT x.id, 'confirmed' AS review, x.source, x.updated_at, x.name AS f1, x.institution AS f2 " +
    `FROM financial_accounts x WHERE ${LIVE}`,
  // About 220 ms for 100,000 statement lines on a laptop (measured 2026-12-02): cheaper than an index kept in step.
  transaction:
    "SELECT x.id, x.review, x.source, x.updated_at, x.statement_date AS dated, x.description AS f1, " +
    `x.counterparty_name AS f2, x.reference AS f3 FROM financial_transactions x WHERE ${DECIDED}`,
}

const FIELDS = ["f1", "f2", "f3"] as const
const TEXT_CHARS = 240
const KINDS_SQL = BUSINESS_KINDS.map((kind) => `'${kind}'`).join(", ")
const IMPORT = "import:"
const WORD_CHAR = /[\p{L}\p{N}]/u

const keyOf = ({ provider, account }: AccountKey) => `${provider}\u0000${account}`

const lineOf = (parts: string[]) => {
  const line = parts.join(" · ").replace(/\s+/gu, " ").trim()
  return line.length <= TEXT_CHARS ? line : `${line.slice(0, TEXT_CHARS - 1)}…`
}

/** "get" finds "Get well" and "INV-get", never "Widget": a word is matched where a word starts. */
export const startsAWord = (folded: string, word: string): boolean => {
  for (let at = folded.indexOf(word); at !== -1; at = folded.indexOf(word, at + 1))
    if (at === 0 || !WORD_CHAR.test(folded[at - 1] as string)) return true
  return false
}

interface Matched {
  kind: BusinessKind
  id: number
  review: "proposed" | "confirmed"
  imported: string | undefined
  parts: string[]
  score: number
  updatedAt: number
  date: string | undefined
}

const DAY = /^\d{4}-\d{2}-\d{2}$/

/**
 * When a hit happened, epoch ms: its day at noon UTC, the same day in every time zone, else its last change. An
 * import's rows are all changed at the import, so only the day tells March's payments from April's.
 */
export const businessHitTime = ({ date, updatedAt }: { date?: string | undefined; updatedAt: number }): number =>
  date === undefined ? updatedAt : Date.parse(`${date}T12:00:00.000Z`)

const matchOf = (kind: BusinessKind, row: Record<string, unknown>, parts: string[], score: number): Matched => {
  const source = String(row.source)
  return {
    kind,
    id: Number(row.id),
    review: row.review === "proposed" ? "proposed" : "confirmed",
    imported: source.startsWith(IMPORT) ? source.slice(IMPORT.length) : undefined,
    parts,
    score,
    updatedAt: Number(row.updated_at),
    date: typeof row.dated === "string" && DAY.test(row.dated) ? row.dated : undefined,
  }
}

const partsOf = (row: Record<string, unknown>) =>
  FIELDS.flatMap((field) => (row[field] == null ? [] : [String(row[field])]))

/** The business kind a chunked record is, and back: a statement line's chunk is a `transaction` hit. */
const MEANING_KINDS: Partial<Record<BusinessKind, ChunkedRecordKind>> = {
  payment: "payment",
  transaction: "transaction",
}

export const businessSearchOver = (context: StoreContext): BusinessSearchStore => {
  const { database } = context
  const matchedOf = (kind: BusinessKind, wanted: string[], anyWord: boolean, unwanted: string[]): Matched[] =>
    database
      .prepare(SEARCHED[kind])
      .all()
      .flatMap((row) => {
        const parts = partsOf(row)
        // A newline between fields keeps a phrase from matching across two of them.
        const folded = fold(parts.join("\n"))
        if (unwanted.some((word) => startsAWord(folded, word))) return []
        // NEED-167 A: a 3+ letter piece inside a word matches too, ranked below a word's start.
        const marks = wanted.map((word) =>
          startsAWord(folded, word) ? 1 : [...word].length >= TITLE_PIECE_LETTERS && folded.includes(word) ? 0.5 : 0,
        )
        const held = marks.filter((mark) => mark > 0).length
        if (anyWord ? held === 0 : held < wanted.length) return []
        return [
          matchOf(
            kind,
            row,
            parts,
            marks.reduce<number>((sum, mark) => sum + mark, 0),
          ),
        ]
      })

  /**
   * The one record that names each imported row's account. A record the owner mapped onto the row later never moves
   * it; a deleted record counts only when no live one is left.
   */
  const sourcesOf = (matched: readonly Matched[]): Map<string, BusinessSource> => {
    const sources = new Map<string, BusinessSource>()
    for (const kind of BUSINESS_KINDS) {
      const ids = matched.filter((one) => one.kind === kind && one.imported !== undefined).map(({ id }) => id)
      if (!ids.length) continue
      const rows = database
        .prepare(
          "SELECT r.entity_id, r.external_id, a.provider, a.external_id AS account FROM records r " +
            "JOIN accounts a ON a.id = r.account_id " +
            "WHERE r.entity_type = ? AND r.entity_id IN (SELECT value FROM json_each(?)) " +
            "ORDER BY r.entity_id, (r.deleted_at IS NOT NULL), r.id",
        )
        .all(kind, JSON.stringify(ids))
      for (const row of rows) {
        const ref = `${kind}:${row.entity_id}`
        if (!sources.has(ref))
          sources.set(ref, {
            provider: String(row.provider),
            account: String(row.account),
            externalId: String(row.external_id),
          })
      }
    }
    return sources
  }

  const find = ({ words, anyWord = false, without = [], accounts, limit }: BusinessSearch): ListResult<BusinessHit> => {
    const foldedAll = (all: string[]) => [...new Set(all.map((word) => fold(word).trim()).filter(Boolean))]
    const wanted = foldedAll(words)
    const unwanted = foldedAll(without)
    if (!wanted.length) return { items: [], hasMore: false }
    const most = Math.min(Math.max(limit ?? 100, 1), BUSINESS_FIND_MAX)
    const within = accounts === undefined ? undefined : new Set(accounts.map(keyOf))
    // Numbers and names are short; folding them here is cheaper than an index the store would keep in step.
    const matched = BUSINESS_KINDS.flatMap((kind) => matchedOf(kind, wanted, anyWord, unwanted)).sort(
      (a, b) =>
        b.score - a.score || businessHitTime(b) - businessHitTime(a) || a.kind.localeCompare(b.kind) || b.id - a.id,
    )
    // Without a scope only the page needs its records; with one, every match is checked against it first.
    const candidates = within === undefined ? matched.slice(0, most + 1) : matched.filter((one) => one.imported)
    const sources = sourcesOf(candidates)
    const kept =
      within === undefined
        ? candidates
        : candidates
            .filter((one) => {
              const source = sources.get(`${one.kind}:${one.id}`)
              return source !== undefined && within.has(keyOf(source))
            })
            .slice(0, most + 1)
    return pageOfRows(hitsOf(kept, sources), most)
  }

  const hitsOf = (matched: readonly Matched[], sources: Map<string, BusinessSource>): BusinessHit[] =>
    matched.map((one): BusinessHit => {
      const ref = `${one.kind}:${one.id}`
      const source = sources.get(ref)
      return {
        kind: one.kind,
        ref,
        review: one.review,
        ...(one.imported === undefined ? {} : { imported: one.imported }),
        ...(source === undefined ? {} : { source }),
        text: lineOf(one.parts),
        updatedAt: one.updatedAt,
        ...(one.date === undefined ? {} : { date: one.date }),
      }
    })

  const hits = (refs: readonly string[]): BusinessHit[] => {
    const wanted = refs.flatMap((ref) => {
      const at = ref.indexOf(":")
      const kind = ref.slice(0, at) as BusinessKind
      return MEANING_KINDS[kind] === undefined ? [] : [{ kind, id: Number(ref.slice(at + 1)) }]
    })
    const found = new Map<string, Matched>()
    for (const kind of Object.keys(MEANING_KINDS) as BusinessKind[]) {
      const ids = wanted.filter((one) => one.kind === kind).map(({ id }) => id)
      if (!ids.length) continue
      for (const row of database
        .prepare(`${SEARCHED[kind]} AND x.id IN (SELECT value FROM json_each(?))`)
        .all(JSON.stringify(ids)))
        found.set(`${kind}:${row.id}`, matchOf(kind, row, partsOf(row), 0))
    }
    const ordered = refs.flatMap((ref) => {
      const one = found.get(ref)
      return one ? [one] : []
    })
    return hitsOf(ordered, sourcesOf(ordered))
  }

  const tasks = (ids?: readonly number[]): TaskHit[] =>
    database
      .prepare(
        "SELECT id, key, package_id, title, status, description, updated_at FROM tasks WHERE deleted_at IS NULL" +
          (ids === undefined ? " ORDER BY updated_at DESC, id DESC" : " AND id IN (SELECT value FROM json_each(?))"),
      )
      .all(...(ids === undefined ? [] : [JSON.stringify(ids)]))
      .map((row) => ({
        id: Number(row.id),
        ref: `task:${String(row.package_id ?? row.key)}`,
        key: String(row.key),
        title: String(row.title),
        status: String(row.status),
        description: row.description == null ? null : String(row.description),
        updatedAt: Number(row.updated_at),
      }))

  const sourceAccounts = (): AccountKey[] =>
    database
      .prepare(
        "SELECT DISTINCT a.provider, a.external_id AS account FROM records r JOIN accounts a ON a.id = r.account_id " +
          `WHERE r.entity_type IN (${KINDS_SQL}) AND r.entity_id IS NOT NULL AND r.deleted_at IS NULL ` +
          "ORDER BY a.provider, a.external_id",
      )
      .all()
      .map((row) => ({ provider: String(row.provider), account: String(row.account) }))

  return {
    find: async (search) => find(search),
    accounts: async () => sourceAccounts(),
    hits: async (refs) => hits(refs),
    recordsToEmbed: async (model, limit) => recordsToEmbed(context, model, limit),
    saveRecordVectors: async (model, dims, records) => saveRecordVectors(context, model, dims, records),
    hasRecordVectors: async (model, kinds) => hasRecordVectors(context, model, kinds),
    nearestRecords: async (model, query, options) => nearestRecords(context, model, query, options),
    tasks: async (ids) => tasks(ids),
  }
}
