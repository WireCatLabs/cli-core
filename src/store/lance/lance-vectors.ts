import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { isCliError } from "@wirecat/cli-base"
import { engineFolder, engineRequire, isEngineInstalled } from "../../engines/install.js"
import { acquireLock } from "../../files/lock.js"
import { type CacheDatabase, isQueryOnly } from "../driver.js"
import { type Candidate, type IndexFilter, indexRowsSql, type VectorIndex } from "../sqlite/vector-index.js"
import {
  entriesAfter,
  JOURNAL,
  journalEnd,
  journalId,
  journalReach,
  nextEntry,
  pruneJournal,
} from "../sqlite/vector-journal.js"
import { LANCE_PIN, lanceRoot } from "../vector-backend.js"
import { holdLance } from "./registry.js"

/**
 * A LanceDB copy of each model's vector index, one folder per model in `vectors.lance/` beside the store: chunk id,
 * kind, account, chat, time, the text's hash and the full vector, with an IVF_PQ index once it is large enough
 * (cli-testing `performance/search/vector-index-file`). `embeddings` stays the source of truth: the folder is
 * derived, rebuilt from it when missing or from another journal, and caught up from `vector_index_journal`.
 *
 * Every write takes a lock beside the folder, so one process writes at a time; one that finds it taken reads the
 * SQLite index instead. A search reads the folder only when it holds every journal entry of its model, so a folder
 * that is behind never hides a new chunk.
 */

/** Rows per partition: LanceDB's documented default; a search probes every partition (#546). */
const ROWS_PER_PARTITION = 8_192
/** Below this a folder is searched without a vector index: a flat scan of so few vectors is exact and quick. */
export const INDEX_FROM = 20_000
const DISTANCE = "cosine"
/** Unindexed rows a search scans flat before a catch-up folds them into the index. */
const UNINDEXED_MAX = 10_000
const CATCH_UP_BATCH = 5_000
const BUILD_BATCH = 20_000
const TABLE = "vectors"
/** How long a search may spend catching its folder up before it reads the SQLite index instead. */
export const SEARCH_CATCH_UP_MS = 1_500

interface LanceQuery {
  distanceType(type: string): LanceQuery
  where(condition: string): LanceQuery
  select(columns: string[]): LanceQuery
  limit(limit: number): LanceQuery
  nprobes(probes: number): LanceQuery
  refineFactor(factor: number): LanceQuery
  toArray(): Promise<Record<string, unknown>[]>
}
interface LanceTable {
  add(data: unknown): Promise<unknown>
  delete(predicate: string): Promise<unknown>
  countRows(filter?: string): Promise<number>
  createIndex(column: string, options: { config: unknown; replace?: boolean }): Promise<void>
  indexStats(name: string): Promise<{ numUnindexedRows?: number } | undefined>
  optimize(options?: { cleanupOlderThan?: Date }): Promise<unknown>
  vectorSearch(vector: Float32Array): LanceQuery
  close(): void
}
interface LanceConnection {
  tableNames(): Promise<string[]>
  openTable(name: string): Promise<LanceTable>
  createEmptyTable(name: string, schema: unknown, options: { mode: "overwrite" }): Promise<LanceTable>
  close(): void
}
export interface LanceModule {
  connect(uri: string): Promise<LanceConnection>
  Index: { ivfPq(options: object): unknown; btree(): unknown }
}
interface Arrow {
  Schema: new (fields: unknown[]) => unknown
  Field: new (name: string, type: unknown, nullable: boolean) => unknown
  Int64: new () => unknown
  Utf8: new () => unknown
  Float32: new () => unknown
  FixedSizeList: new (size: number, child: unknown) => unknown
  Table: new (columns: Record<string, unknown>) => unknown
  makeVector(values: unknown): unknown
  makeData(options: object): unknown
  vectorFromArray(values: unknown[], type: unknown): unknown
}
export interface LanceEngine {
  lancedb: LanceModule
  arrow: Arrow
}

/**
 * The engine `config set vector_backend lancedb` installed into the WireCat data folder; failing that, one beside
 * cli-core (a development checkout, or a package the owner installed there). Never downloads: a search must not.
 */
export const loadLance = async (env: NodeJS.ProcessEnv = process.env): Promise<LanceEngine> => {
  const require = isEngineInstalled(LANCE_PIN, env)
    ? engineRequire(engineFolder(LANCE_PIN, env))
    : createRequire(import.meta.url)
  const main = require.resolve("@lancedb/lancedb")
  // Its logger, read once at load, warns on stderr that each new folder "will be created"; stderr may be an agent's.
  process.env.LANCEDB_LOG ??= "error"
  const lancedb = (await import(pathToFileURL(main).href)) as LanceModule
  const arrow = createRequire(main)("apache-arrow") as Arrow
  return { lancedb, arrow }
}

export { lanceRoot }

const folderName = (model: string) =>
  `${model.replace(/[^A-Za-z0-9._-]+/g, "_")}-${createHash("sha256").update(model).digest("hex").slice(0, 8)}`

export const modelFolder = (store: string, model: string): string => join(lanceRoot(store), folderName(model))

/** What a folder holds, written after each commit; a write that stopped before it is replayed, which is harmless. */
export interface LanceState {
  model: string
  /** The journal it follows and the store's index row it copies: either changing means a rebuild. */
  journal: string
  index: number
  dims: number
  /** The last journal entry it holds. */
  applied: number
  /** While rebuilt: the last chunk id written; null once whole. */
  building: number | null
  /** IVF partitions of its vector index; 0 while it has none. */
  partitions: number
  rows: number
  optimizedAt: number
  /** When every version but the latest was last removed; missing on a folder from before this field, due for one. */
  cleanedAt?: number
}

const STATE = "state.json"

export const readState = (folder: string): LanceState | undefined => {
  try {
    return JSON.parse(readFileSync(join(folder, STATE), "utf8")) as LanceState
  } catch {
    return undefined
  }
}

const writeState = (folder: string, state: LanceState) => {
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  const temporary = join(folder, `${STATE}.${process.pid}.tmp`)
  writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 })
  renameSync(temporary, join(folder, STATE))
}

const folderBytes = (folder: string): number =>
  existsSync(folder)
    ? readdirSync(folder, { withFileTypes: true }).reduce(
        (sum, entry) =>
          sum + (entry.isDirectory() ? folderBytes(join(folder, entry.name)) : statSync(join(folder, entry.name)).size),
        0,
      )
    : 0

interface IndexRow {
  id: number
  model: string
  dims: number
}

const indexRows = (database: CacheDatabase): IndexRow[] =>
  database
    .prepare("SELECT id, model, dims FROM vector_indexes ORDER BY id")
    .all()
    .map((row) => ({ id: Number(row.id), model: String(row.model), dims: Number(row.dims) }))

const quoted = (text: string) => `'${text.replaceAll("'", "''")}'`

const condition = (filter: IndexFilter) =>
  [
    `kind = ${quoted(filter.kind)}`,
    `account = ${Math.trunc(filter.account)}`,
    ...(filter.chat === undefined ? [] : [`chat = ${Math.trunc(filter.chat)}`]),
    ...(filter.since === undefined ? [] : [`occurred_at >= ${Math.trunc(filter.since)}`]),
    ...(filter.before === undefined ? [] : [`occurred_at < ${Math.trunc(filter.before)}`]),
  ].join(" AND ")

/**
 * A folder large enough for a vector index that has none, or holds four times the rows its partitions were made for:
 * probing every partition stays right, but each grows slower to scan.
 */
const untrained = (rows: number, partitions: number) =>
  rows >= INDEX_FROM && (partitions === 0 || rows > partitions * ROWS_PER_PARTITION * 4)

/** A folder whose last compaction's replaced versions may still be on disk: one written before `cleanedAt` existed. */
const cleanupDue = (state: LanceState) => state.cleanedAt === undefined || state.cleanedAt < state.optimizedAt

const isLocked = (error: unknown) => isCliError(error) && error.details.reason === "file.locked"

export interface LanceStatus {
  model: string
  folder: string
  bytes: number
  rows: number | null
  state: "ready" | "behind" | "building" | "missing"
  behind: number
  partitions: number
}

export interface LanceVectors {
  /**
   * Candidates as the SQLite index gives them, or undefined when the folder cannot answer for `model` now. Once the
   * folder has a vector index, LanceDB takes `k × refine` candidates by their compressed codes and returns the `k`
   * nearest of them by the full vectors.
   */
  knn(
    index: VectorIndex & { model: string },
    filter: IndexFilter,
    query: Float32Array,
    k: number,
    refine: number,
  ): Promise<Candidate[] | undefined>
  /**
   * Replays the journal into each folder until done or `until`; true once every folder holds it all, false while one
   * is held by another process, must be rebuilt, or LanceDB cannot load.
   */
  catchUp(until?: () => boolean): Promise<boolean>
  /** Rebuilds the folders that need it and (re)trains their vector index: minutes on a large store. */
  build(options?: { until?: () => boolean; progress?: (line: string) => void }): Promise<void>
  status(): Promise<LanceStatus[]>
  close(): Promise<void>
}

export interface LanceOptions {
  store: string
  env?: NodeJS.ProcessEnv
  warn?: (line: string) => void
  load?: () => Promise<LanceEngine>
}

export const lanceVectorsOver = (database: CacheDatabase, options: LanceOptions): LanceVectors => {
  const { store, env = process.env, warn = () => {} } = options
  let engine: Promise<LanceEngine | undefined> | undefined
  const engineOf = () => {
    engine ??= (options.load ?? (() => loadLance(env)))().catch((error: unknown) => {
      warn(
        `vector_backend is lancedb, but LanceDB could not be loaded (${error instanceof Error ? error.message : String(error)}); ` +
          "searching the SQLite index — run `config set vector_backend lancedb` again to install it",
      )
      return undefined
    })
    return engine
  }
  const connections = new Map<string, Promise<LanceConnection>>()
  const connect = async (folder: string) => {
    const lance = await engineOf()
    if (!lance) return undefined
    let found = connections.get(folder)
    if (!found) {
      found = lance.lancedb.connect(folder)
      found.catch(() => connections.delete(folder))
      connections.set(folder, found)
    }
    return found
  }
  const openTable = async (folder: string) => {
    const connection = await connect(folder)
    if (!connection || !(await connection.tableNames()).includes(TABLE)) return undefined
    return connection.openTable(TABLE)
  }
  // One write at a time in this process too: a search's catch-up and an upkeep's must not interleave.
  let queue: Promise<unknown> = Promise.resolve()
  let writing = 0
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    writing++
    const counted = () => work().finally(() => writing--)
    const next = queue.then(counted, counted)
    queue = next.catch(() => undefined)
    return next
  }
  const locked = async <T>(folder: string, work: () => Promise<T>): Promise<T | "busy"> => {
    let lock: Awaited<ReturnType<typeof acquireLock>>
    try {
      lock = await acquireLock(`${folder}.lock`)
    } catch (error) {
      if (isLocked(error)) return "busy"
      throw error
    }
    try {
      return await work()
    } finally {
      await lock.release().catch(() => {})
    }
  }

  const batchOf = (arrow: Arrow, dims: number, rows: Record<string, unknown>[]) => {
    const vectors = new Float32Array(rows.length * dims)
    rows.forEach((row, index) => {
      const bytes = row.vector as Uint8Array
      vectors.set(
        new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)),
        index * dims,
      )
    })
    const int64 = (name: string) => arrow.makeVector(BigInt64Array.from(rows, (row) => BigInt(Number(row[name]))))
    const values = arrow.makeData({ type: new arrow.Float32(), length: vectors.length, data: vectors })
    const listType = new arrow.FixedSizeList(dims, new arrow.Field("item", new arrow.Float32(), true))
    return new arrow.Table({
      id: int64("id"),
      kind: arrow.vectorFromArray(
        rows.map((row) => String(row.kind)),
        new arrow.Utf8(),
      ),
      account: int64("account"),
      chat: int64("chat"),
      occurred_at: int64("occurred_at"),
      hash: arrow.vectorFromArray(
        rows.map((row) => String(row.hash)),
        new arrow.Utf8(),
      ),
      vector: arrow.makeVector(arrow.makeData({ type: listType, length: rows.length, nullCount: 0, child: values })),
    })
  }
  const schemaOf = (arrow: Arrow, dims: number) =>
    new arrow.Schema([
      new arrow.Field("id", new arrow.Int64(), false),
      new arrow.Field("kind", new arrow.Utf8(), false),
      new arrow.Field("account", new arrow.Int64(), false),
      new arrow.Field("chat", new arrow.Int64(), false),
      new arrow.Field("occurred_at", new arrow.Int64(), false),
      new arrow.Field("hash", new arrow.Utf8(), false),
      new arrow.Field(
        "vector",
        new arrow.FixedSizeList(dims, new arrow.Field("item", new arrow.Float32(), true)),
        false,
      ),
    ])

  /** The folder's state when it copies this index of this journal, whole; undefined when it must be rebuilt. */
  const currentState = (row: IndexRow, folder: string, journal: string) => {
    const state = readState(folder)
    if (!state || state.journal !== journal || state.index !== row.id || state.dims !== row.dims) return undefined
    if (state.applied > journalReach(database)) return undefined
    return state
  }

  /**
   * Compacts, folds new rows into the indexes and removes every version but the latest, under the folder's lock. A
   * cleanup that kept ten minutes of versions left the whole table from before each compaction beside it, doubling the
   * folder for an hour or more (3.5 of 7.2 GB on a store of 1.1 M vectors). One call still leaves its compaction's
   * version beside the index update after it, so a second removes it; the cutoff is ahead of the clock because a
   * version written in the same millisecond is not older than it. A search in another process that opened a removed version gets a rejected query
   * (checked with LanceDB 0.42.1) and reads the SQLite index instead (`searchVectors`).
   */
  const optimize = async (table: LanceTable, folder: string, state: LanceState, force: boolean) => {
    const unindexed = state.partitions > 0 ? ((await table.indexStats("vector_idx"))?.numUnindexedRows ?? 0) : 0
    const due = force || cleanupDue(state) || unindexed > UNINDEXED_MAX
    if (!due && Date.now() - state.optimizedAt < 60 * 60_000) return
    await table.optimize({ cleanupOlderThan: new Date(Date.now() + 60_000) })
    await table.optimize({ cleanupOlderThan: new Date(Date.now() + 60_000) })
    const now = Date.now()
    writeState(folder, { ...state, rows: await table.countRows(), optimizedAt: now, cleanedAt: now })
  }

  /**
   * One chunk id at a time: given a list (`IN`, `json_each` or a range), SQLite walks every embedding of the model
   * first, 157 s for 5,000 ids among 200,000 vectors against 36 ms this way (cli-testing
   * `performance/search/lancedb-backend`).
   */
  const deriver = (row: IndexRow) => {
    const one = database.prepare(indexRowsSql(row.model, row.dims, "WHERE k.id = ?"))
    return (ids: number[]) => ids.flatMap((id) => one.all(id))
  }

  /**
   * Replays one folder's journal entries; "busy" when another process writes it, "stale" when it must rebuild.
   * Compacting is left to upkeep (`compact`): it can take seconds, and a search has only its catch-up budget.
   */
  const catchUpOne = async (row: IndexRow, journal: string, until: () => boolean, compact = true) => {
    const folder = modelFolder(store, row.model)
    const before = currentState(row, folder, journal)
    if (!before || before.building !== null) return "stale" as const
    const tidy = compact && cleanupDue(before)
    if (!tidy && nextEntry(database, row.model, before.applied) === undefined) return "done" as const
    const lance = await engineOf()
    if (!lance) return "stale" as const
    return locked(folder, async () => {
      let state = currentState(row, folder, journal)
      if (!state || state.building !== null) return "stale" as const
      const table = await openTable(folder)
      if (!table) return "stale" as const
      const derive = deriver(row)
      let wrote = false
      for (;;) {
        const entries = entriesAfter(database, row.model, state.applied, CATCH_UP_BATCH)
        if (!entries) break
        await table.delete(`id IN (${entries.chunks.join(",")})`)
        const rows = derive(entries.chunks)
        if (rows.length > 0) await table.add(batchOf(lance.arrow, row.dims, rows))
        state = { ...state, applied: entries.through }
        writeState(folder, state)
        wrote = true
        if (until()) return "done" as const
      }
      if (wrote) {
        state = { ...state, rows: await table.countRows() }
        writeState(folder, state)
      }
      if (compact && wrote) await optimize(table, folder, state, false)
      // A cleanup alone that fails is tried again next upkeep; it must not stop the other folders' catch-up.
      else if (compact && cleanupDue(state)) await optimize(table, folder, state, false).catch(() => undefined)
      return "done" as const
    })
  }

  const buildOne = async (row: IndexRow, journal: string, until: () => boolean, progress: (line: string) => void) => {
    const folder = modelFolder(store, row.model)
    const known = currentState(row, folder, journal)
    const lance = await engineOf()
    if (!lance) return
    // A state that names a table no longer there or no longer readable would keep every search on SQLite for good.
    const held = () => openTable(folder).catch(() => undefined)
    if (known && known.building === null && !untrained(known.rows, known.partitions) && (await held())) return
    await locked(folder, async () => {
      let state = currentState(row, folder, journal)
      const connection = await connect(folder)
      if (!connection) return
      let table = state ? await held() : undefined
      // A batch written after the state last was: written again below.
      if (state && table && state.building !== null) await table.delete(`id > ${state.building}`)
      if (!state || !table) {
        state = {
          model: row.model,
          journal,
          index: row.id,
          dims: row.dims,
          applied: journalEnd(database),
          building: 0,
          partitions: 0,
          rows: 0,
          optimizedAt: Date.now(),
        }
        writeState(folder, state)
        table = await connection.createEmptyTable(TABLE, schemaOf(lance.arrow, row.dims), { mode: "overwrite" })
        progress(`copying the vectors of ${row.model} into ${folder}`)
      }
      if (state.building !== null) {
        const page = database.prepare("SELECT id FROM chunks WHERE id > ? ORDER BY id LIMIT ?")
        const derive = deriver(row)
        for (;;) {
          const ids: number[] = page.all(state.building, BUILD_BATCH).map(({ id }) => Number(id))
          const rows = derive(ids)
          if (rows.length > 0) await table.add(batchOf(lance.arrow, row.dims, rows))
          state = { ...state, building: ids.at(-1) ?? state.building }
          if (ids.length < BUILD_BATCH) break
          writeState(folder, state)
          if (until()) return
        }
        for (const column of ["kind", "account", "chat", "occurred_at"])
          await table.createIndex(column, { config: lance.lancedb.Index.btree() })
        state = { ...state, building: null, rows: await table.countRows() }
        writeState(folder, state)
      }
      const rows = await table.countRows()
      if (untrained(rows, state.partitions)) {
        if (until()) return
        const wanted = Math.ceil(rows / ROWS_PER_PARTITION)
        progress(`indexing ${rows} vectors of ${row.model} (IVF_PQ, ${wanted} partitions)`)
        await table.createIndex("vector", {
          config: lance.lancedb.Index.ivfPq({ distanceType: DISTANCE, numPartitions: wanted }),
          replace: true,
        })
        state = { ...state, partitions: wanted, rows }
        writeState(folder, state)
        await optimize(table, folder, state, true)
      }
    })
  }

  const withJournal = <T>(fallback: T, work: (journal: string) => Promise<T>): Promise<T> => {
    const journal = journalId(database)
    return journal === undefined ? Promise.resolve(fallback) : work(journal)
  }

  return {
    knn: async (index, filter, query, k, refine) => {
      const row = { id: indexIdOf(database, index.model), model: index.model, dims: index.dims }
      if (row.id === undefined) return undefined
      const journal = journalId(database)
      if (journal === undefined) return undefined
      const folder = modelFolder(store, index.model)
      let state = currentState(row as IndexRow, folder, journal)
      if (!state || state.building !== null) return undefined
      if (state.partitions === 0 && state.rows >= INDEX_FROM * 2) return undefined
      if (nextEntry(database, index.model, state.applied) !== undefined) {
        // Behind a build or a compaction of this process the wait has no bound: the SQLite index answers now.
        if (writing > 0) return undefined
        const stop = Date.now() + SEARCH_CATCH_UP_MS
        await serial(() => catchUpOne(row as IndexRow, journal, () => Date.now() >= stop, false)).catch(() => undefined)
        state = currentState(row as IndexRow, folder, journal)
        if (!state || nextEntry(database, index.model, state.applied) !== undefined) return undefined
      }
      const table = await openTable(folder)
      if (!table) return undefined
      let search = table
        .vectorSearch(query)
        .distanceType(DISTANCE)
        .where(condition(filter))
        .select(["id", "hash", "_distance"])
        .limit(k)
      // Every partition: under an account filter the nearest ones often hold none of its rows, and fewer probes found a
      // fifth to a half of the answer on the owner's store. It reads the compressed codes once a process, not vectors.
      if (state.partitions > 0) search = search.nprobes(state.partitions)
      if (state.partitions > 0 && refine >= 1) search = search.refineFactor(Math.round(refine))
      return (await search.toArray()).map((found) => ({
        id: Number(found.id),
        hash: String(found.hash),
        distance: found._distance === null || found._distance === undefined ? null : Number(found._distance),
      }))
    },
    catchUp: (until = () => false) =>
      withJournal(true, async (journal) => {
        let all = true
        for (const row of indexRows(database)) {
          if (until()) return false
          const done = await serial(() => catchUpOne(row, journal, until))
          if (done !== "done") all = false
        }
        prune(journal)
        return all
      }),
    build: ({ until = () => false, progress = () => {} } = {}) =>
      withJournal(undefined, async (journal) => {
        for (const row of indexRows(database)) {
          if (until()) return
          await serial(() => buildOne(row, journal, until, progress))
          await serial(() => catchUpOne(row, journal, until))
        }
        prune(journal)
      }),
    status: async () => {
      const journal = journalId(database)
      return Promise.all(
        indexRows(database).map(async (row): Promise<LanceStatus> => {
          const folder = modelFolder(store, row.model)
          const state = journal === undefined ? undefined : currentState(row, folder, journal)
          const behind =
            state && journal !== undefined
              ? Number(
                  database
                    .prepare(`SELECT count(*) AS n FROM ${JOURNAL} WHERE seq > ? AND (model IS NULL OR model = ?)`)
                    .get(state.applied, row.model)?.n ?? 0,
                )
              : 0
          return {
            model: row.model,
            folder,
            bytes: folderBytes(folder),
            rows: state?.rows ?? null,
            state: !state ? "missing" : state.building !== null ? "building" : behind > 0 ? "behind" : "ready",
            behind,
            partitions: state?.partitions ?? 0,
          }
        }),
      )
    },
    close: async () => {
      await queue.catch(() => undefined)
      for (const connection of connections.values()) (await connection.catch(() => undefined))?.close()
      connections.clear()
    },
  }

  /** Entries every folder of this journal holds go; a folder that must rebuild starts from the journal's end. */
  function prune(journal: string) {
    if (isQueryOnly(database)) return
    const lowest = indexRows(database).reduce((low, row) => {
      const state = currentState(row, modelFolder(store, row.model), journal)
      return state ? Math.min(low, state.applied) : low
    }, Number.POSITIVE_INFINITY)
    pruneJournal(database, Number.isFinite(lowest) ? lowest : journalEnd(database))
  }
}

const indexIdOf = (database: CacheDatabase, model: string): number | undefined => {
  const row = database.prepare("SELECT id FROM vector_indexes WHERE model = ?").get(model)
  return row ? Number(row.id) : undefined
}

export const attachLance = (database: CacheDatabase, options: LanceOptions): LanceVectors =>
  holdLance(database, lanceVectorsOver(database, options))

export { detachLance, lanceOf } from "./registry.js"
