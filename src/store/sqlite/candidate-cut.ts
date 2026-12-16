import type { ResolvedPredicate } from "../../search/lucene/resolved.js"
import type { CacheDatabase, SqlValue } from "../driver.js"
import type { Corpus } from "./lucene-fields.js"

/** How much a cut of the candidates grows when the rows it kept do not fill the page. */
const CUT_GROWTH = 4
/** About how many time index entries one page holds: the walk pays one page per this many. */
const NEWEST_WALK = 256
/** Indexes that hold the columns a scope reads (account, chat, sender, deleted, for messages time), by row key. */
const SCOPES: Record<string, { index: string; columns: string[] }> = {
  messages: {
    index: "messages_by_id_scope",
    columns: ["id", "account_id", "chat_id", "sender_identity_id", "deleted_at", "sent_at"],
  },
  emails: { index: "emails_by_id_scope", columns: ["id", "account_id", "chat_id", "sender_identity_id", "deleted_at"] },
}

/**
 * Whether a messages search of mail accounts only has nothing to read: mail lives in the mail tables, and only a store
 * from before them holds mail as messages. One index step, against a read of every candidate's scope.
 */
export const noMessagesOf = (
  database: CacheDatabase,
  corpus: Corpus,
  accounts: { provider: string; account: string }[],
) =>
  corpus.rows === "messages" &&
  accounts.length > 0 &&
  accounts.every(({ provider }) => provider === "email") &&
  database
    .prepare(
      "SELECT 1 FROM accounts ac JOIN messages m ON m.account_id = ac.id WHERE ac.provider = 'email' " +
        "AND ac.external_id IN (SELECT value FROM json_each(?)) LIMIT 1",
    )
    .get(JSON.stringify(accounts.map(({ account }) => account))) === undefined

const held = new WeakMap<CacheDatabase, Map<string, boolean>>()
/** A read-only open reads a store from before version 82 as it is, without the scope indexes. */
const hasIndex = (database: CacheDatabase, index: string): boolean => {
  const known = held.get(database) ?? new Map<string, boolean>()
  held.set(database, known)
  if (!known.has(index))
    known.set(
      index,
      database.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?").get(index) !== undefined,
    )
  return known.get(index) as boolean
}

/**
 * The corpus's rows as `alias`, read from the scope index, when `columns` are all it reads of them; else undefined.
 * SQLite looks a row up by its key, never by an index that starts with it, unless told to.
 */
const scopeRows = (database: CacheDatabase, corpus: Corpus, alias: string, columns: string[]): string | undefined => {
  const { table } = corpus.newest
  const scope = SCOPES[table]
  if (!scope || !hasIndex(database, scope.index) || columns.some((column) => !scope.columns.includes(column)))
    return undefined
  return corpus.rows === table
    ? `${table} ${alias} INDEXED BY ${scope.index}`
    : `${corpus.rows.replace(`FROM ${table})`, `FROM ${table} INDEXED BY ${scope.index})`)} ${alias}`
}

/** The columns `statement` reads of the row named `alias`. */
const columnsOf = (statement: string, alias: string): string[] => [
  ...new Set([...statement.matchAll(new RegExp(`\\b${alias}\\.(\\w+)`, "g"))].map(([, column]) => column as string)),
]

const OUTGOING_INDEX = "messages_by_chat_id_outgoing_sender_identity_id"
const OUTGOING = /\bm\.outgoing = 1\b/g
/**
 * `m.outgoing = 1` as one step in the outgoing index, keyed by the chat, sender and id the scope index holds: a
 * `from:me` search with words otherwise kept the candidates out of the scope index, and its page read the row of
 * every one of 19,000 to keep 300 (194 MB, 2.4 s cold on the owner's store; from the indexes 55 MB, 0.36 s).
 */
const outgoingProbe = `EXISTS (SELECT 1 FROM messages o INDEXED BY ${OUTGOING_INDEX} WHERE o.chat_id = m.chat_id AND o.outgoing = 1 AND o.sender_identity_id IS m.sender_identity_id AND o.rowid = m.id)`

/**
 * `statement` reading the candidates' rows from the scope index instead, when it reads no other column of theirs
 * (a messages `outgoing` test is read from its own index).
 */
export const scoped = (database: CacheDatabase, corpus: Corpus, statement: string): string | undefined => {
  const joined = `CROSS JOIN ${corpus.rows} m `
  if (!statement.includes(joined)) return undefined
  // Led by a chat, its messages are found by `chat_id`: the scope index starts with the key and would be read whole.
  if (statement.includes(`FROM ${corpus.threads} c `)) return undefined
  const probed =
    corpus.rows === "messages" && hasIndex(database, OUTGOING_INDEX)
      ? statement.replace(OUTGOING, outgoingProbe)
      : statement
  const rows = scopeRows(database, corpus, "m", columnsOf(probed, "m"))
  return rows && probed.replace(joined, `CROSS JOIN ${rows} `)
}

/**
 * Context sets (`SELECT r.id FROM <rows> r …`, see `placesOf`), each read from the scope index when it reads only the
 * index's columns. A row holds its text: read by key, the sender and chat check of every word match cost 39 MB cold
 * for messages on the owner's store; for mail holding a common word 319 MB, 1.2 s (from the index 72 MB, 0.29 s).
 */
export const scopedContext = <Part extends { sql: string }>(database: CacheDatabase, corpus: Corpus, sets: Part[]) =>
  sets.map((set) => {
    const from = `FROM ${corpus.rows} r `
    const rows = set.sql.includes(from) && scopeRows(database, corpus, "r", columnsOf(set.sql, "r"))
    return rows ? { ...set, sql: set.sql.replace(from, `FROM ${rows} `) } : set
  })

/**
 * `statement` prepared over the scope index when it reads nothing else of a row. Counting a common word's matches by
 * chat read 75 MB of message rows, 1.2–2.2 s cold on the owner's store; from the index, 3–27 MB.
 */
export const prepareScoped = (database: CacheDatabase, corpus: Corpus, statement: string) =>
  database.prepare(scoped(database, corpus, statement) ?? statement)

/**
 * `from` for the keys of a `from:me` filter without words, read by chat and `outgoing`; `from` as it is otherwise.
 * Led by the account index SQLite read every message row to test `outgoing` (865 MB, 9 s cold on the owner's store;
 * 40 MB by chat). Named, because with a date SQLite picked the time index and read the rows again. Keys only: a page
 * may stop early on an ordered walk.
 */
export const outgoingByChats = (
  database: CacheDatabase,
  corpus: Corpus,
  from: string,
  leaves: readonly { node: ResolvedPredicate }[],
): string =>
  corpus.rows === "messages" &&
  from.startsWith("FROM messages m JOIN chats c ON c.id=m.chat_id ") &&
  leaves.some(({ node }) => node.resolution?.outgoing) &&
  hasIndex(database, OUTGOING_INDEX)
    ? `FROM chats c JOIN accounts ac ON ac.id=c.account_id CROSS JOIN messages m INDEXED BY ${OUTGOING_INDEX} ON m.chat_id=c.id LEFT JOIN identities i ON i.id=m.sender_identity_id`
    : from

/** An `ORDER BY` list's expressions, without their directions. */
const keyExpressions = (keys: string): string[] => {
  const parts: string[] = []
  let depth = 0,
    start = 0
  for (let at = 0; at <= keys.length; at++) {
    const char = keys[at]
    if (char === "(") depth++
    else if (char === ")") depth--
    else if ((char === "," && depth === 0) || at === keys.length) {
      const part = keys.slice(start, at).trim()
      if (part) parts.push(part.replace(/\s+(ASC|DESC)$/i, ""))
      start = at + 1
    }
  }
  return parts
}

/** Rows in key order, each with its `DENSE_RANK`: equal keys share a place. */
const densePlaces = (rows: Record<string, unknown>[], keys: number): { id: number; place: number }[] => {
  const names = Array.from({ length: keys }, (_, key) => `k${key}`)
  let place = 0
  return rows.map((row, index) => {
    const before = rows[index - 1]
    if (!before || names.some((name) => row[name] !== before[name])) place++
    return { id: Number(row.id), place }
  })
}

interface Compiled {
  database: CacheDatabase
  corpus: Corpus
  /** The `WITH` clause; its first table is `d`, the candidates, made by `driver`. */
  withRanking: string
  ranked: { sql: string[]; params: SqlValue[] }
  driver: { params: SqlValue[] } | undefined
  /** Set when `f` holds the bm25 of the candidates. */
  ranking: string | undefined
  rankedFrom: string
  where: { sql: string; params: SqlValue[] }
}

/**
 * A word's start can name thousands of candidates, and the page statement read every one's row before it kept a
 * page. Their order is the index keys (`keys`: tiers and bm25, `undefined` when another key comes first), then the
 * newest first. Both are read without a row: the keys from the word index, the time from an index on it. The page
 * statement runs on the first `size` candidates in that order and every tie of the last; each candidate left out
 * sorts after each one kept, so a page it fills is the page all of them give. Otherwise the cut grows, and at last
 * the statement runs on every candidate. `tail` are the parameters after the `WITH` clause's.
 */
export const pageFromCut = (
  { database, corpus, withRanking, ranked, driver, ranking, rankedFrom, where }: Compiled,
  { keys, notIn }: { keys: string | undefined; notIn: string },
  sql: (withRanking: string) => string,
  tail: SqlValue[],
): Record<string, unknown>[] => {
  const need = Number(tail.at(-1))
  const page = (clause: string, params: SqlValue[]) => database.prepare(sql(clause)).all(...params, ...tail)
  if (!driver || keys === undefined) return page(withRanking, ranked.params)
  // The keys as columns, their peers told apart here: a window over thousands of candidates cost more than the sort.
  const columns = keyExpressions(keys)
  const ranks = `${withRanking}SELECT m.id AS id${columns.map((key, index) => `, ${key} AS k${index}`).join("")}`
  const ordered = keys ? ` ORDER BY ${keys}` : ""
  // In scope only, when an index holds what the scope reads: else a narrow scope leaves every cut short.
  const inScope = scoped(
    database,
    corpus,
    `${ranks} ${rankedFrom} WHERE ${where.sql}${notIn && ` AND ${notIn}`}${ordered}`,
  )
  const placed = densePlaces(
    inScope
      ? database.prepare(inScope).all(...ranked.params, ...where.params)
      : database
          .prepare(
            `${ranks} FROM d m${ranking ? " LEFT JOIN f ON f.id=m.id" : ""}${notIn && ` WHERE ${notIn}`}${ordered}`,
          )
          .all(...ranked.params),
    columns.length,
  )
  const cut = `WITH ${["d(id) AS MATERIALIZED (SELECT value FROM json_each(?))", ...ranked.sql.slice(1)].join(", ")} `
  const rest = ranked.params.slice(driver.params.length)
  const { table, time } = corpus.newest
  const rows = Number(database.prepare(`SELECT max(id) AS n FROM ${table}`).get()?.n ?? 0)
  const keptOf = (size: number): number[] => {
    const last = placed[size - 1]?.place
    const before = placed.filter(({ place }) => place < (last as number)).map(({ id }) => id)
    const group = placed.filter(({ place }) => place === last).map(({ id }) => id)
    const room = size - before.length
    // The walk reads about room × rows ÷ group index entries; without it, each of the group's rows is a page.
    if (group.length <= room || group.length * group.length * NEWEST_WALK < room * rows) return [...before, ...group]
    const listed = JSON.stringify(group)
    const newest = database
      .prepare(
        `SELECT id, ${time} AS at FROM ${table} WHERE +id IN (SELECT value FROM json_each(?)) ORDER BY ${time} DESC LIMIT ?`,
      )
      .all(listed, room)
    const at = newest.at(-1)?.at
    // NULL sorts last newest first, so a NULL at the cut leaves the rest of the group tied with it.
    if (newest.length < room || at == null) return [...before, ...group]
    const ties = database
      .prepare(`SELECT id FROM ${table} WHERE ${time} = ? AND +id IN (SELECT value FROM json_each(?))`)
      .all(at as SqlValue, listed)
    return [...new Set([...before, ...newest.map(({ id }) => Number(id)), ...ties.map(({ id }) => Number(id))])]
  }
  const all = placed.map(({ id }) => id)
  for (let size = need * CUT_GROWTH; size < placed.length; ) {
    const kept = keptOf(size)
    if (kept.length === placed.length) break
    const found = page(cut, [JSON.stringify(kept), ...rest])
    if (found.length >= need) return found
    // Grown by the share of kept rows the filters let through, so a narrow filter costs one more step, not many.
    size = found.length ? size * Math.max(CUT_GROWTH, Math.ceil((2 * need) / found.length)) : placed.length
  }
  // Placed in scope, they are every candidate the statement keeps.
  return inScope ? page(cut, [JSON.stringify(all), ...rest]) : page(withRanking, ranked.params)
}
