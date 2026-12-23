import { randomUUID } from "node:crypto"
import type { CacheDatabase } from "../driver.js"
import { writeBatch } from "./transaction.js"

/**
 * Every chunk id that passes `vector_index_redo`, in order, while the LanceDB backend is chosen: SQLite triggers cannot
 * write to a LanceDB folder, so each process replays this to bring the folder up to the store. Made at run time, like
 * the vec0 tables, under the `vector_index_` names that `store recover` and the damage check treat as derived; a
 * build before it keeps filling it through the trigger, which lives in the file.
 */
export const JOURNAL = "vector_index_journal"
const TRIGGER = `${JOURNAL}_redo`
/** In `store_settings`: a new id whenever the journal starts again, so a folder that followed an older one rebuilds. */
const JOURNAL_ID = "vector_journal_id"

/** Past this many entries nobody is catching up (LanceDB not installed, nothing searched): start again. */
export const JOURNAL_CAP = 2_000_000

const exists = (database: CacheDatabase, name: string) =>
  database.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(name) !== undefined

/** The journal's id, or undefined while there is none: nothing then keeps a LanceDB folder in step. */
export const journalId = (database: CacheDatabase): string | undefined => {
  if (!exists(database, TRIGGER) || !exists(database, JOURNAL)) return undefined
  const row = database.prepare("SELECT value FROM store_settings WHERE key = ?").get(JOURNAL_ID)
  return row ? String(row.value) : undefined
}

/** For a file put in place of another: the next writable open starts a new journal, and every folder rebuilds. */
export const forgetJournal = (database: CacheDatabase): void => {
  database.prepare("DELETE FROM store_settings WHERE key = ?").run(JOURNAL_ID)
}

const start = (database: CacheDatabase, now: number) => {
  database.exec(`DROP TRIGGER IF EXISTS ${TRIGGER}`)
  database.exec(`DROP TABLE IF EXISTS ${JOURNAL}`)
  database.exec(
    `CREATE TABLE ${JOURNAL} (seq INTEGER PRIMARY KEY AUTOINCREMENT, chunk_id INTEGER NOT NULL, model TEXT)`,
  )
  database.exec(`CREATE TRIGGER ${TRIGGER} AFTER INSERT ON vector_index_redo BEGIN
    INSERT INTO ${JOURNAL} (chunk_id, model) VALUES (new.chunk_id, new.model);
  END`)
  database
    .prepare(
      "INSERT INTO store_settings (key, value, at) VALUES (?, ?, ?) " +
        "ON CONFLICT (key) DO UPDATE SET value = excluded.value, at = excluded.at",
    )
    .run(JOURNAL_ID, randomUUID(), now)
}

const stop = (database: CacheDatabase) => {
  database.exec(`DROP TRIGGER IF EXISTS ${TRIGGER}`)
  database.exec(`DROP TABLE IF EXISTS ${JOURNAL}`)
  database.prepare("DELETE FROM store_settings WHERE key = ?").run(JOURNAL_ID)
}

/**
 * On a writable open: the journal exists exactly while `on`. Off, it is dropped, so the SQLite backend writes nothing
 * more than before; on again, it starts with a new id and every folder rebuilds.
 */
export const keepJournal = (database: CacheDatabase, on: boolean, now: number): void => {
  const id = journalId(database)
  if (on && id !== undefined) {
    if (journalSize(database) > JOURNAL_CAP) writeBatch(database, () => start(database, now))
    return
  }
  if (!on && id === undefined && !exists(database, JOURNAL) && !exists(database, TRIGGER)) return
  writeBatch(database, () => (on ? start(database, now) : stop(database)))
}

const journalSize = (database: CacheDatabase) =>
  Number(database.prepare(`SELECT max(seq) - min(seq) + 1 AS n FROM ${JOURNAL}`).get()?.n ?? 0)

export const journalEnd = (database: CacheDatabase): number =>
  Number(database.prepare(`SELECT coalesce(max(seq), 0) AS seq FROM ${JOURNAL}`).get()?.seq ?? 0)

/** The last entry ever written, also once pruned: a folder past it followed another copy of this store. */
export const journalReach = (database: CacheDatabase): number =>
  Number(database.prepare("SELECT seq FROM sqlite_sequence WHERE name = ?").get(JOURNAL)?.seq ?? 0)

/** The first entry after `after` that changes `model`'s rows, or undefined when the folder holds them all. */
export const nextEntry = (database: CacheDatabase, model: string, after: number): number | undefined => {
  const row = database
    .prepare(`SELECT seq FROM ${JOURNAL} WHERE seq > ? AND (model IS NULL OR model = ?) ORDER BY seq LIMIT 1`)
    .get(after, model)
  return row ? Number(row.seq) : undefined
}

/** Up to `limit` entries after `after` for `model`: the chunk ids to derive again, and the last seq read. */
export const entriesAfter = (
  database: CacheDatabase,
  model: string,
  after: number,
  limit: number,
): { chunks: number[]; through: number } | undefined => {
  const rows = database
    .prepare(`SELECT seq, chunk_id FROM ${JOURNAL} WHERE seq > ? AND (model IS NULL OR model = ?) ORDER BY seq LIMIT ?`)
    .all(after, model, limit)
  if (rows.length === 0) return undefined
  return {
    chunks: [...new Set(rows.map((row) => Number(row.chunk_id)))],
    through: Number(rows.at(-1)?.seq),
  }
}

/** Entries every folder has applied; `through` is the lowest seq any folder still needs, less one. */
export const pruneJournal = (database: CacheDatabase, through: number): void => {
  if (through <= 0) return
  const first = database.prepare(`SELECT 1 FROM ${JOURNAL} WHERE seq <= ? LIMIT 1`).get(through)
  if (first) writeBatch(database, () => database.prepare(`DELETE FROM ${JOURNAL} WHERE seq <= ?`).run(through))
}
