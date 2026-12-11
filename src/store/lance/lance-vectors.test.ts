import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs"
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
import { journalId } from "../sqlite/vector-journal.js"
import { detachLance, INDEX_FROM, lanceOf, lanceRoot, modelFolder, readState } from "./lance-vectors.js"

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

  it("**trains an IVF_PQ index** once large enough, and keeps recall against the exact answer", async () => {
    const path = storeWithBackend("lancedb")
    const context = await open(path)
    const vector = unitVectors(DIMS, 11)
    const { account } = addMessages(context, { model: MODEL, dims: DIMS, count: INDEX_FROM + 500, vector })
    await lanceOf(context.database)?.build()
    const state = readState(modelFolder(path, MODEL))
    expect(state?.partitions).toBeGreaterThan(0)
    let kept = 0
    const queries = 10
    for (let n = 0; n < queries; n++) {
      const query = vector()
      const { viaLance, viaSqlite, answered } = await bothBackends(context, () =>
        nearestMessages(context, account, { model: MODEL, limit: 10, query }),
      )
      expect(answered).toBe(true)
      const exact = new Set((viaSqlite as { messageId: string }[]).map(({ messageId }) => messageId))
      kept += (viaLance as { messageId: string }[]).filter(({ messageId }) => exact.has(messageId)).length
    }
    expect(kept / (queries * 10)).toBeGreaterThanOrEqual(0.95)
    expect(JSON.parse(readFileSync(join(modelFolder(path, MODEL), "state.json"), "utf8")).building).toBeNull()
  }, 120_000)
})
