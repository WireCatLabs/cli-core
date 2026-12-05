import type { CodeChange, CodeComment } from "../../domain/code.js"
import { RRF_K } from "../../search/fusion.js"
import { clauseIn, type QueryWord, type StoredWord, tokensOf, wordMatches } from "../../search/word-match.js"
import { fold } from "../normalize.js"
import type { AccountKey } from "../types.js"
import { findAccountPk } from "./accounts.js"
import { type CodeWordIndex, codeWordHitsSql } from "./code-queries.js"
import { excerptOf } from "./crm-files.js"
import type { StoreContext } from "./open.js"
import { respelledWords } from "./respelled-query.js"
import { read } from "./transaction.js"
import { wordQueryOf } from "./word-query.js"
import { SOURCE_WORDS } from "./words.js"

export type CodeHitKind = CodeWordIndex
export const CODE_HIT_KINDS: readonly CodeHitKind[] = ["change", "review", "comment", "release"]

export interface CodeSearch {
  words: string[]
  anyWord?: boolean
  /** A row holding any of these, in any form a searched word would match, is left out. */
  without?: string[]
  exact?: boolean
  /** Absent: every account's. */
  accounts?: AccountKey[]
  kinds?: readonly CodeHitKind[]
  limit?: number
  offset?: number
  /** `false`: a word no row holds stays as typed, with no nearest spellings, for `search all --quick`. */
  respell?: boolean
}

/** One change, review, change comment or release found by its words. */
export interface CodeHit {
  account: AccountKey
  kind: CodeHitKind
  /** The row's own id at the provider. */
  externalId: string
  /** A comment's kind: each is its own id space at the provider. */
  commentKind?: CodeComment["kind"]
  repository: { externalId: string; fullName: string; host: string }
  /** The change it is, or the one it is on; absent for a release. */
  change?: { externalId: string; number: number; title: string; status: CodeChange["status"] }
  /** A release's name, else its tag; a review's status. */
  name?: string
  status?: string
  /** A line comment's file. */
  path?: string | null
  body: string | null
  /** The author's login, else the name. */
  author: string | null
  url: string | null
  /** When it was last updated, submitted or published, as the provider says. */
  at: number | null
  excerpt: string
}

const CANDIDATES = 2_000
const PAGE = 200
const MOST = 500

type Row = Record<string, unknown>

const COMMON =
  "x.id, x.external_id, x.url, r.external_id AS repository, r.full_name, r.host, a.provider, " +
  "a.external_id AS account, coalesce(i.login, i.name) AS author"
const CHANGE = "c.external_id AS change_id, c.number, c.title AS change_title, c.status AS change_status"

const ROWS: Record<CodeHitKind, string> = {
  change:
    `SELECT ${COMMON}, x.external_id AS change_id, x.number, x.title AS change_title, x.status AS change_status, ` +
    "x.title, x.body, x.external_updated_at AS at FROM code_changes x " +
    "JOIN code_repositories r ON r.id = x.repository_id",
  review:
    `SELECT ${COMMON}, ${CHANGE}, x.status, x.body, x.submitted_at AS at FROM code_reviews x ` +
    "JOIN code_changes c ON c.id = x.change_id JOIN code_repositories r ON r.id = c.repository_id",
  comment:
    `SELECT ${COMMON}, ${CHANGE}, x.kind AS comment_kind, x.path, x.body, ` +
    "coalesce(x.external_updated_at, x.external_created_at) AS at FROM code_comments x " +
    "JOIN code_changes c ON c.id = x.commentable_id JOIN code_repositories r ON r.id = x.repository_id",
  release:
    `SELECT ${COMMON}, coalesce(x.name, x.tag_name) AS title, x.body, ` +
    "coalesce(x.published_at, x.external_created_at) AS at FROM code_releases x " +
    "JOIN code_repositories r ON r.id = x.repository_id",
}

const rowsSql = (kind: CodeHitKind) =>
  `${ROWS[kind]} JOIN accounts a ON a.id = x.account_id ` +
  "LEFT JOIN code_identities i ON i.id = x.author_identity_id WHERE x.id IN (SELECT value FROM json_each(?))"

const text = (value: unknown) => (value === null || value === undefined ? null : String(value))

/** The words a row is matched on: what its word index holds. */
const wordsOf = (kind: CodeHitKind, row: Row): string =>
  (kind === "review" || kind === "comment" ? [row.body] : [row.title, row.body]).filter(Boolean).join("\n")

const hitOf = (kind: CodeHitKind, row: Row, excerpt: string): CodeHit => ({
  account: { provider: String(row.provider), account: String(row.account) },
  kind,
  externalId: String(row.external_id),
  ...(kind === "comment" ? { commentKind: String(row.comment_kind) as CodeComment["kind"], path: text(row.path) } : {}),
  repository: { externalId: String(row.repository), fullName: String(row.full_name), host: String(row.host) },
  ...(kind === "release"
    ? { name: String(row.title) }
    : {
        change: {
          externalId: String(row.change_id),
          number: Number(row.number),
          title: String(row.change_title),
          status: String(row.change_status) as CodeChange["status"],
        },
      }),
  ...(kind === "review" ? { status: String(row.status) } : {}),
  body: text(row.body),
  author: text(row.author),
  url: text(row.url),
  at: row.at === null || row.at === undefined ? null : Number(row.at),
  excerpt,
})

/**
 * Changes, reviews, change comments and releases by their words, matched as `store.tracker.find` matches (same stems,
 * prefix rule, `exact` and `anyWord`), each index ranked by itself and the lists merged by reciprocal rank, every
 * kind with the same weight: the scores of two indexes are never compared (docs/dev/CODE.md, "Search").
 */
export const findCode = async (
  context: StoreContext,
  {
    words,
    anyWord = false,
    without = [],
    exact = false,
    accounts,
    kinds = CODE_HIT_KINDS,
    limit,
    offset = 0,
    respell = true,
  }: CodeSearch,
): Promise<{ items: CodeHit[]; hasMore: boolean; capped?: true }> => {
  const { database } = context
  const fixes = await respelledWords(context, words, SOURCE_WORDS.code, exact || !respell)
  const query = wordQueryOf(words, exact, fixes)
  if (!query) return { items: [], hasMore: false }
  const excluded = wordQueryOf(without, exact)?.clauses ?? []
  const most = Math.min(Math.max(limit ?? 100, 1), MOST)
  const wanted = offset + most + 1
  const scoped =
    accounts?.map((one) => findAccountPk(context, one)).filter((one): one is number => one !== undefined) ?? undefined
  if (scoped !== undefined && !scoped.length) return { items: [], hasMore: false }
  return read(database, () => {
    let capped = false
    const lists = kinds.map((kind) => {
      const hits = codeWordHitsSql(kind, query.match(anyWord), scoped, CANDIDATES + 1)
      const ids = database
        .prepare(hits.sql)
        .all(...hits.params)
        .map(({ id }) => Number(id))
      if (ids.length > CANDIDATES) capped = true
      const rowsOf = database.prepare(rowsSql(kind))
      const found: { row: Row; held: StoredWord[]; hit: QueryWord[][]; score: number; at: number }[] = []
      // As in the tracker: all words matched rank by the index alone, so reading stops once the page is full; some of
      // them rank by how many matched first, over every candidate.
      for (let at = 0; at < Math.min(ids.length, CANDIDATES); at += PAGE) {
        if (!anyWord && found.length >= wanted) break
        const batch = ids.slice(at, Math.min(at + PAGE, CANDIDATES))
        const byId = new Map(rowsOf.all(JSON.stringify(batch)).map((row) => [Number(row.id), row]))
        for (const id of batch) {
          const row = byId.get(id)
          if (!row) continue
          const held = tokensOf(wordsOf(kind, row)).map((token) => ({ token, literal: fold(token) }))
          if (excluded.some((clause) => clauseIn(clause, held, exact))) continue
          const hit = query.clauses.filter((clause) => clauseIn(clause, held, exact))
          if (anyWord ? hit.length > 0 : hit.length === query.clauses.length)
            found.push({ row, held, hit, score: hit.length, at: found.length })
          if (!anyWord && found.length >= wanted) break
        }
      }
      return found.sort((a, b) => b.score - a.score || a.at - b.at).map((one) => ({ ...one, kind }))
    })
    const ordered = lists
      .flatMap((list, place) => list.map((one, rank) => ({ one, vote: 1 / (RRF_K + rank + 1), place })))
      .sort((a, b) => b.vote - a.vote || a.place - b.place)
      .slice(offset, wanted)
    return {
      items: ordered.slice(0, most).map(({ one: { kind, row, held, hit } }) => {
        const matched = held
          .filter((word) =>
            hit.some((clause) => clause.some((alternatives) => alternatives.some((p) => wordMatches(p, word, exact)))),
          )
          .map(({ token }) => token)
        return hitOf(kind, row, excerptOf(wordsOf(kind, row), [...words, ...matched]))
      }),
      // A capped search may hold more past what was read; an empty page ends the paging.
      hasMore: ordered.length > most || (capped && ordered.length > 0),
      ...(capped ? { capped: true as const } : {}),
    }
  })
}
