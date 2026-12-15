import { type ChildProcess, spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join } from "node:path"
import { fileURLToPath } from "node:url"
import { build } from "esbuild"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { acquireLock } from "../../files/lock.js"
import { addMessages, expectedRows, heldRows, storeWithBackend, unitVectors } from "../../testing/lance-store.js"
import { nearestMessages } from "../sqlite/message-chunks.js"
import type { StoreContext } from "../sqlite/open.js"
import { openStoreContext } from "../sqlite/open-store.js"
import { detachLance, lanceOf, modelFolder } from "./lance-vectors.js"

const MODEL = "local:invented:16"
const DIMS = 16
let program: string

/**
 * A second CLI, as a separate process: it writes messages with vectors into the shared store, deletes some, and
 * catches the LanceDB folder up after each round, then until nothing is left; it prints whether it got there.
 */
const CHILD = `
import { openStoreContext } from ${JSON.stringify(fileURLToPath(new URL("../sqlite/open-store.ts", import.meta.url)))}
import { attachLance, detachLance } from ${JSON.stringify(fileURLToPath(new URL("./lance-vectors.ts", import.meta.url)))}
import { addMessages, unitVectors } from ${JSON.stringify(fileURLToPath(new URL("../../testing/lance-store.ts", import.meta.url)))}
import * as lancedb from "@lancedb/lancedb"
import * as arrow from "apache-arrow"
const [path, tag, rounds, seed] = process.argv.slice(2)
const context = await openStoreContext({ path, warn: () => {} })
// Bundled into a temporary folder, it would look for LanceDB beside the bundle: given the checkout's instead.
await detachLance(context.database)
const lance = attachLance(context.database, { store: path, load: async () => ({ lancedb, arrow }) })
const vector = unitVectors(${DIMS}, Number(seed))
let busy = 0
let caught = 0
for (let round = 0; round < Number(rounds); round++) {
  addMessages(context, { model: ${JSON.stringify(MODEL)}, dims: ${DIMS}, count: 40, tag: tag + "-" + round + "-", vector })
  if (round % 2 === 1)
    context.database
      .prepare("DELETE FROM chunks WHERE content_hash IN (SELECT content_hash FROM chunks WHERE content_hash LIKE ? LIMIT 3)")
      .run("h-" + tag + "-" + (round - 1) + "-%")
  if (await lance.catchUp()) caught++
  else busy++}
let done = false
for (let tries = 0; tries < 200 && !done; tries++) {
  done = await lance.catchUp()
  if (!done) await new Promise((resolve) => setTimeout(resolve, 25))
}
await detachLance(context.database)
context.database.close()
process.stdout.write(JSON.stringify({ done, busy, caught }))
`

beforeAll(async () => {
  const folder = mkdtempSync(join(tmpdir(), "lance-child-"))
  program = join(folder, "stdin.mjs")
  await build({
    stdin: { contents: CHILD, resolveDir: fileURLToPath(new URL(".", import.meta.url)), loader: "ts" },
    // Split, so the Bun driver stays behind its dynamic import and Node never loads `bun:sqlite`.
    outdir: folder,
    splitting: true,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    platform: "node",
    format: "esm",
    plugins: [
      {
        name: "packages-from-this-checkout",
        setup(builder) {
          builder.onResolve({ filter: /^[^./]/ }, (args) =>
            isAbsolute(args.path)
              ? undefined
              : { path: /^[a-z]+:/.test(args.path) ? args.path : import.meta.resolve(args.path), external: true },
          )
        },
      },
    ],
  })
}, 60_000)

const opened: StoreContext[] = []
afterEach(async () => {
  for (const context of opened.splice(0)) {
    await detachLance(context.database)
    context.database.close()
  }
})

const run = (args: string[]): ChildProcess =>
  spawn(process.execPath, [program, ...args], { stdio: ["ignore", "pipe", "pipe"], env: process.env })

const outputOf = async (child: ChildProcess) => {
  let out = ""
  let err = ""
  child.stdout?.on("data", (chunk) => {
    out += String(chunk)
  })
  child.stderr?.on("data", (chunk) => {
    err += String(chunk)
  })
  const [code] = await once(child, "exit")
  return { code, out, err }
}

const seeded = async () => {
  const path = storeWithBackend("lancedb", "lance-many-")
  const context = await openStoreContext({ path, warn: () => {} })
  opened.push(context)
  addMessages(context, { model: MODEL, dims: DIMS, count: 300, vector: unitVectors(DIMS, 1) })
  await lanceOf(context.database)?.build()
  return { path, context }
}

describe("several processes writing one store with the LanceDB backend", () => {
  it("**one writes the folder at a time, and it ends equal to the store**, while another searches it", async () => {
    const { path, context } = await seeded()
    // Each child's first write compacts the folder and cleans up its old versions under the searches below.
    const stateFile = join(modelFolder(path, MODEL), "state.json")
    writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(readFileSync(stateFile, "utf8")), optimizedAt: 0 }))
    const children = Promise.all(["a", "b", "c", "d"].map((tag, n) => outputOf(run([path, tag, "6", String(n + 2)]))))
    let finished = false
    void children.finally(() => {
      finished = true
    })
    const account = Number(context.database.prepare("SELECT id FROM accounts").get()?.id)
    const query = unitVectors(DIMS, 99)()
    const lance = lanceOf(context.database)
    if (!lance) throw new Error("no LanceDB backend")
    const knn = vi.spyOn(lance, "knn")
    let searches = 0
    while (!finished) {
      expect(await nearestMessages(context, account, { model: MODEL, limit: 10, query })).toHaveLength(10)
      searches++
    }
    expect(searches).toBeGreaterThan(0)
    const asked = await Promise.allSettled(knn.mock.results.map(({ value }) => value))
    // A search may find its folder behind, or the version it opened removed by a child's cleanup ("Not found"), and
    // take the SQLite index; every search above still answered. Nothing else may fail.
    const failed = asked.flatMap((found) => (found.status === "rejected" ? [String(found.reason)] : []))
    expect(failed.filter((reason) => !/not found/i.test(reason))).toEqual([])
    knn.mockRestore()
    const results = await children
    for (const { code, out, err } of results) {
      expect(err).toBe("")
      expect(code).toBe(0)
      expect(JSON.parse(out).done).toBe(true)
    }
    expect(await lanceOf(context.database)?.catchUp()).toBe(true)
    expect(await heldRows(path, MODEL)).toEqual(expectedRows(context, MODEL, DIMS))
    // Every child added 6 × 40 messages and deleted 3 × 3 chunks.
    expect(expectedRows(context, MODEL, DIMS)).toHaveLength(300 + 4 * (240 - 9))
    const lock = `${modelFolder(path, MODEL)}.lock`
    expect(existsSync(lock) ? readdirSync(lock) : []).toEqual([])
    const rounds = results.map(({ out }) => JSON.parse(out) as { busy: number; caught: number })
    expect(rounds.reduce((sum, { caught }) => sum + caught, 0)).toBeGreaterThan(0)
  }, 120_000)

  it("**a process that finds the folder locked leaves it alone**, and catches up once the lock is free", async () => {
    const { path, context } = await seeded()
    const lock = await acquireLock(`${modelFolder(path, MODEL)}.lock`)
    const child = outputOf(run([path, "w", "2", "3"]))
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    expect(await heldRows(path, MODEL)).toHaveLength(300)
    await lock.release()
    const { code, out } = await child
    expect(code).toBe(0)
    expect(JSON.parse(out)).toEqual({ done: true, busy: 2, caught: 0 })
    expect(await heldRows(path, MODEL)).toEqual(expectedRows(context, MODEL, DIMS))
  }, 60_000)

  it("**a process killed while it catches up leaves a folder the next one completes**", async () => {
    const { path, context } = await seeded()
    addMessages(context, { model: MODEL, dims: DIMS, count: 8_000, tag: "late", vector: unitVectors(DIMS, 8) })
    const child = run([path, "k", "0", "9"])
    const exited = outputOf(child)
    await new Promise((resolve) => setTimeout(resolve, 400))
    child.kill("SIGKILL")
    await exited
    expect(await lanceOf(context.database)?.catchUp()).toBe(true)
    expect(await heldRows(path, MODEL)).toEqual(expectedRows(context, MODEL, DIMS))
  }, 120_000)
})
