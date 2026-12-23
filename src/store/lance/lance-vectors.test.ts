import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  addMessages,
  chooseBackend,
  expectedRows,
  heldRows,
  storeWithBackend,
  unitVectors,
} from "../../testing/lance-store.js"
import { nearestMessages } from "../sqlite/message-chunks.js"
import type { StoreContext } from "../sqlite/open.js"
import { openStoreContext } from "../sqlite/open-store.js"
import { noteStoreReplaced } from "../sqlite/system-events.js"
import type { Candidate } from "../sqlite/vector-index.js"
import { journalId } from "../sqlite/vector-journal.js"
import { REFINE, searchPartitions, searchVectors } from "../sqlite/vector-search.js"
import { saveVectors } from "../sqlite/vectors.js"
import {
  detachLance,
  INDEX_FROM,
  type LanceState,
  lanceOf,
  lanceRoot,
  modelFolder,
  readState,
} from "./lance-vectors.js"

const MODEL = "local:invented:16"
const DIMS = 16

const opened: StoreContext[] = []
afterEach(async () => {
  for (const context of opened.splice(0)) {
    await detachLance(context.database)
    context.database.close()
  }
})

const open = async (path: string, options: { warn?: (line: string) => void } = {}) => {
  const context = await openStoreContext({ path, now: () => 1000, warn: options.warn ?? (() => {}) })
  opened.push(context)
  return context
}

const close = async (context: StoreContext) => {
  opened.splice(opened.indexOf(context), 1)
  await detachLance(context.database)
  context.database.close()
}

/** The same search through LanceDB and through the SQLite index, which the owner's choice falls back to. */
const bothBackends = async (context: StoreContext, search: () => Promise<unknown>) => {
  const lance = lanceOf(context.database)
  if (!lance) throw new Error("no LanceDB backend")
  const knn = vi.spyOn(lance, "knn")
  const viaLance = await search()
  const answered = (await Promise.all(knn.mock.results.map(({ value }) => value))).every((found) => found)
  expect(knn, "LanceDB was asked").toHaveBeenCalled()
  knn.mockResolvedValue(undefined)
  const viaSqlite = await search()
  knn.mockRestore()
  return { viaLance, viaSqlite, answered }
}

describe("the LanceDB vector backend", () => {
  it("**answers searches by meaning as the SQLite index does**, with every filter", async () => {
    const path = storeWithBackend("lancedb")
    const context = await open(path)
    const vector = unitVectors(DIMS)
    const { account, chats } = addMessages(context, { model: MODEL, dims: DIMS, count: 600, vector })
    await lanceOf(context.database)?.build()
    expect((await lanceOf(context.database)?.status())?.[0]).toMatchObject({ model: MODEL, state: "ready", rows: 600 })
    for (const filter of [{}, { chatKey: chats[1] }, { since: 1_100_000 }, { chatKey: chats[2], before: 1_300_000 }]) {
      const query = vector()
      const { viaLance, viaSqlite, answered } = await bothBackends(context, () =>
        nearestMessages(context, account, { model: MODEL, limit: 10, query, ...filter }),
      )
      expect(answered).toBe(true)
      expect(viaLance).toEqual(viaSqlite)
    }
  })

  it("**catches up the changes made since**, before a search reads it", async () => {
    const path = storeWithBackend("lancedb")
    const context = await open(path)
    const vector = unitVectors(DIMS, 3)
    const { account } = addMessages(context, { model: MODEL, dims: DIMS, count: 200, vector })
    await lanceOf(context.database)?.build()
    const near = vector()
    addMessages(context, { model: MODEL, dims: DIMS, count: 5, tag: "new", vector: () => near })
    context.database.prepare("DELETE FROM chunks WHERE content_hash = 'h-m-0'").run()
    const { viaLance, answered } = await bothBackends(context, () =>
      nearestMessages(context, account, { model: MODEL, limit: 5, query: near }),
    )
    expect(answered).toBe(true)
    expect((viaLance as { messageId: string }[]).map(({ messageId }) => messageId).sort()).toEqual(
      ["new0", "new1", "new2", "new3", "new4"].sort(),
    )
    expect(await heldRows(path, MODEL)).toEqual(expectedRows(context, MODEL, DIMS))
  })

  it("**falls back to the SQLite index** when the folder is missing, damaged or LanceDB cannot load", async () => {
    const path = storeWithBackend("lancedb")
    const context = await open(path)
    const vector = unitVectors(DIMS, 5)
    const { account } = addMessages(context, { model: MODEL, dims: DIMS, count: 100, vector })
    const query = vector()
    const search = () => nearestMessages(context, account, { model: MODEL, limit: 10, query })
    const truth = await search()
    // Never built: nothing to read.
    expect(
      await lanceOf(context.database)?.knn(
        { table: "", dims: DIMS, ready: true, format: "int8", model: MODEL },
        { kind: "message", account },
        query,
        10,
        20,
      ),
    ).toBeUndefined()
    await lanceOf(context.database)?.build()
    const folder = modelFolder(path, MODEL)
    renameSync(join(folder, "vectors.lance"), join(folder, "gone"))
    expect(await search()).toEqual(truth)
    await lanceOf(context.database)?.build()
    expect(await heldRows(path, MODEL)).toEqual(expectedRows(context, MODEL, DIMS))
    writeFileSync(join(folder, "state.json"), "{")
    expect(await search()).toEqual(truth)
    await close(context)

    const warned: string[] = []
    const other = await openStoreContext({ path, warn: (line) => warned.push(line) })
    opened.push(other)
    await detachLance(other.database)
    const { attachLance } = await import("./lance-vectors.js")
    attachLance(other.database, {
      store: path,
      warn: (line) => warned.push(line),
      load: () => Promise.reject(new Error("no build for this computer")),
    })
    await lanceOf(other.database)?.build()
    expect(await nearestMessages(other, account, { model: MODEL, limit: 10, query })).toEqual(truth)
    expect(warned.join("\n")).toMatch(/LanceDB could not be loaded \(no build for this computer\)/)
  })

  it("**rebuilds a folder that followed another journal**, and starts a journal only while chosen", async () => {
    const path = storeWithBackend("lancedb")
    let context = await open(path)
    const vector = unitVectors(DIMS, 9)
    addMessages(context, { model: MODEL, dims: DIMS, count: 50, vector })
    await lanceOf(context.database)?.build()
    const first = journalId(context.database)
    expect(readState(modelFolder(path, MODEL))?.journal).toBe(first)
    await close(context)

    writeFileSync(join(dirname(path), "config.json"), "{")
    context = await open(path)
    expect(journalId(context.database)).toBe(first)
    await close(context)

    chooseBackend(path, "sqlite")
    context = await open(path)
    expect(journalId(context.database)).toBeUndefined()
    expect(lanceOf(context.database)).toBeUndefined()
    expect(
      context.database.prepare("SELECT 1 FROM sqlite_master WHERE name LIKE 'vector_index_journal%'").all(),
    ).toEqual([])
    addMessages(context, { model: MODEL, dims: DIMS, count: 5, tag: "while-off", vector })
    await close(context)

    chooseBackend(path, "lancedb")
    context = await open(path)
    expect(journalId(context.database)).not.toBe(first)
    expect((await lanceOf(context.database)?.status())?.[0]?.state).toBe("missing")
    await lanceOf(context.database)?.build()
    expect(await heldRows(path, MODEL)).toEqual(expectedRows(context, MODEL, DIMS))
    expect(existsSync(lanceRoot(path))).toBe(true)
  })

  it.each([
    ["store restore", true],
    ["a copy of the file put back by hand", false],
  ])("**finds what was saved after %s**, as the SQLite index does", async (_how, noted) => {
    const path = storeWithBackend("lancedb")
    let context = await open(path)
    const vector = unitVectors(DIMS, 11)
    addMessages(context, { model: MODEL, dims: DIMS, count: 40, vector })
    await lanceOf(context.database)?.build()
    context.database.prepare("VACUUM INTO ?").run(`${path}.backup`)
    addMessages(context, { model: MODEL, dims: DIMS, count: 30, tag: "after-backup", vector })
    await lanceOf(context.database)?.catchUp()
    await close(context)

    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true })
    renameSync(`${path}.backup`, path)
    if (noted) await noteStoreReplaced(path, { type: "store.restored", tool: "chat", schema: 1 })
    context = await open(path)
    addMessages(context, { model: MODEL, dims: DIMS, count: 5, tag: "after-restore", vector })
    expect((await lanceOf(context.database)?.status())?.[0]?.state).toBe("missing")
    await lanceOf(context.database)?.build()

    expect(await heldRows(path, MODEL)).toEqual(expectedRows(context, MODEL, DIMS))
  })

  it("**trains an IVF_PQ index** once large enough, and keeps recall against the exact answer", async () => {
    const path = storeWithBackend("lancedb")
    const context = await open(path)
    // LanceDB's IVF_PQ keeps a byte per 16 dimensions: at 16 one byte a vector, coarser than any real model (768 → 48).
    // Texts on one topic sit together. On uniform noise refine 20 gave 0.93 in one run and passed in another (the
    // partitions are trained at random); clustered it holds 1.0, and 0.88 without refine, which this test catches.
    const dims = 64
    const model = "local:invented:64"
    const vector = clusteredVectors(dims, 11)
    const { account } = addMessages(context, { model, dims, count: INDEX_FROM + 500, vector })
    await lanceOf(context.database)?.build()
    const state = readState(modelFolder(path, model))
    expect(state?.partitions).toBeGreaterThan(0)
    let kept = 0
    const queries = 10
    for (let n = 0; n < queries; n++) {
      const query = vector()
      const { viaLance, viaSqlite, answered } = await bothBackends(context, () =>
        nearestMessages(context, account, { model, limit: 10, query }),
      )
      expect(answered).toBe(true)
      const exact = new Set((viaSqlite as { messageId: string }[]).map(({ messageId }) => messageId))
      kept += (viaLance as { messageId: string }[]).filter(({ messageId }) => exact.has(messageId)).length
    }
    expect(kept / (queries * 10)).toBeGreaterThanOrEqual(0.95)
    expect(JSON.parse(readFileSync(join(modelFolder(path, model), "state.json"), "utf8")).building).toBeNull()
    expect(versions(path, model)).toBe(1)
  }, 120_000)

  it("**keeps one version of its table** after a build, and an older folder shrinks on its next upkeep", async () => {
    const path = storeWithBackend("lancedb")
    const context = await open(path)
    const vector = unitVectors(DIMS, 13)
    addMessages(context, { model: MODEL, dims: DIMS, count: 200, vector })
    await lanceOf(context.database)?.build()
    expect(versions(path)).toBe(1)
    // A catch-up within the hour adds versions and leaves compaction for later.
    addMessages(context, { model: MODEL, dims: DIMS, count: 5, tag: "new", vector })
    await lanceOf(context.database)?.catchUp()
    expect(versions(path)).toBeGreaterThan(1)
    // As a folder written before `cleanedAt` was: its compaction's replaced versions may still be there.
    const folder = modelFolder(path, MODEL)
    const { cleanedAt: _, ...older } = readState(folder) as LanceState
    writeFileSync(join(folder, "state.json"), JSON.stringify(older))
    await lanceOf(context.database)?.catchUp()
    expect(versions(path)).toBe(1)
    expect(readState(folder)?.cleanedAt).toBeGreaterThan(0)
    expect(await heldRows(path, MODEL)).toEqual(expectedRows(context, MODEL, DIMS))
  })

  it("**asks LanceDB only for a kind and account with rows**, and sees a new one at once", async () => {
    const path = storeWithBackend("lancedb")
    const context = await open(path)
    const { database } = context
    const vector = unitVectors(DIMS, 17)
    const { account } = addMessages(context, { model: MODEL, dims: DIMS, count: 50, vector })
    const others = ["b", "c", "d"].map((name) =>
      Number(
        database
          .prepare(
            "INSERT INTO accounts (provider, external_id, created_at, updated_at) VALUES ('example', ?, 1, 1) RETURNING id",
          )
          .get(name)?.id,
      ),
    )
    await lanceOf(database)?.build()
    const lance = lanceOf(database)
    if (!lance) throw new Error("no LanceDB backend")
    const knn = vi.spyOn(lance, "knn")
    const survivors = (candidates: Candidate[]) => ({
      results: candidates.slice(0, 10),
      best: candidates.slice(0, 10).map(({ id }) => id),
    })
    const query = vector()
    const found = await searchPartitions(database, MODEL, ["message", "memory"], query, 10, survivors)
    expect(knn.mock.calls.map(([, filter]) => filter)).toEqual([{ kind: "message", account }])
    expect(knn.mock.calls[0]?.[4]).toBe(REFINE)
    expect(found).toHaveLength(10)

    const other = others[1] as number
    database
      .prepare(
        `INSERT INTO chunks (chunkable_type, chunkable_id, position, start_offset, end_offset, content_hash,
          account_id, occurred_at, created_at, updated_at) VALUES ('memory', 1, 0, 0, 1, 'h-memory', ?, 1, 1, 1)`,
      )
      .run(other)
    saveVectors(context, MODEL, DIMS, [{ hash: "h-memory", vector: query }])
    knn.mockClear()
    const memories = await searchVectors(database, MODEL, { kind: "memory", account: other }, query, 5, survivors)
    expect(knn).toHaveBeenCalledTimes(1)
    expect(memories?.map(({ hash }) => hash)).toEqual(["h-memory"])
    knn.mockRestore()

    // The int8 index, through a delete that is rolled back: the pair holds its row again.
    await detachLance(database)
    const memory = () => searchVectors(database, MODEL, { kind: "memory", account: other }, query, 5, survivors)
    database.exec("BEGIN")
    database.prepare("DELETE FROM chunks WHERE content_hash = 'h-memory'").run()
    expect(await memory()).toEqual([])
    database.exec("ROLLBACK")
    expect((await memory())?.map(({ hash }) => hash)).toEqual(["h-memory"])
  })
})

/** Unit vectors around 400 centres, as the vectors of texts on a few hundred topics. */
const clusteredVectors = (dims: number, seed: number) => {
  const centre = unitVectors(dims, seed)
  const centres = Array.from({ length: 400 }, centre)
  const noise = unitVectors(dims, seed + 1)
  let n = 0
  return () => {
    const near = centres[(n++ * 7919) % centres.length] as Float32Array
    const offset = noise()
    const vector = near.map((value, index) => value + 0.5 * (offset[index] as number))
    const norm = Math.hypot(...vector)
    return vector.map((value) => value / norm)
  }
}

const versions = (store: string, model = MODEL) =>
  readdirSync(join(modelFolder(store, model), "vectors.lance", "_versions")).filter((name) =>
    name.endsWith(".manifest"),
  ).length
