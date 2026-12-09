import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type Server } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { type Embedder, openEmbedder, openLocalEmbedder } from "./embed.js"
import {
  askWorker,
  embedWorker,
  placeOf,
  type RunningWorker,
  serveEmbedWorker,
  vectorsOf,
  viaWorker,
  type WorkerSetup,
  workerSetup,
} from "./embed-worker.js"
import { locateMeaningEngine, meaningFolders } from "./engine.js"
import type { TextModel } from "./models.js"

const repository = fileURLToPath(new URL("../..", import.meta.url))

const tiny: TextModel = {
  id: "tiny",
  title: "a five-word model",
  languages: "test",
  licence: "none",
  dims: 4,
  maxTokens: 8,
  chunksPerSecond: 1,
  pooling: "mean",
  prefix: { query: "fish ", passage: "" },
  onnx: "onnx/model.onnx",
  files: [],
}
const fixtures = fileURLToPath(new URL("./fixtures", import.meta.url))
const texts = ["cat", "cat dog", "dog fish cat"]

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const runtimeDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "ew-"))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const setUp = async (idleMs = 60_000) => {
  const env = { XDG_RUNTIME_DIR: runtimeDir(), WIRECAT_EMBED_WORKER: "1" }
  const folder = embedWorker(env) as string
  const setup = workerSetup(tiny, fixtures, 1, await meaningFolders({}), env, idleMs) as WorkerSetup
  return { env, folder, setup, place: placeOf(folder, setup.key) }
}

const serving = async (setup: WorkerSetup, place: ReturnType<typeof placeOf>) => {
  const served: string[][] = []
  const worker = (await serveEmbedWorker(setup, place, {
    open: async (...args) => {
      const embedder = await openLocalEmbedder(...args)
      return {
        ...embedder,
        embed: (texts, kind) => {
          served.push(texts)
          return embedder.embed(texts, kind)
        },
      }
    },
    running: () => false,
  })) as RunningWorker
  cleanups.push(() => worker.stop())
  return { worker, served }
}

const listening = async (path: string, answer: (line: string) => string | undefined): Promise<Server> => {
  const server = createServer((socket) => {
    socket.setEncoding("utf8")
    socket.on("data", (line: string) => {
      const reply = answer(line)
      if (reply !== undefined) socket.end(reply)
    })
  })
  await new Promise<void>((resolve) => server.listen(path, resolve))
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  return server
}

const inProcess = async (kind: "query" | "passage" = "query") => {
  const local = await openLocalEmbedder(tiny, fixtures, { threads: 1 })
  try {
    return await local.embed(texts, kind)
  } finally {
    await local.close()
  }
}

/** The client with a spy on the in-process load and on starting the worker. */
const client = async (folder: string, timeouts?: { connectMs?: number; replyMs?: number; hedgeMs?: number }) => {
  const counts = { local: 0, started: 0 }
  const embedder = await viaWorker(
    folder,
    tiny,
    fixtures,
    { threads: 1, idleMs: 60_000 },
    () => {
      counts.local += 1
      return openLocalEmbedder(tiny, fixtures, { threads: 1 })
    },
    {
      start: () => {
        counts.started += 1
      },
      ...(timeouts ? { timeouts } : {}),
    },
  )
  cleanups.push(() => embedder.close())
  return { embedder, counts }
}

// Windows has no Unix socket folder for it: the worker is off there, and a command embeds in-process.
const unix = describe.skipIf(process.platform === "win32")

unix("the embedding worker", () => {
  it("**gives exactly the in-process vectors**, and the client loads no model of its own", async () => {
    const { env, folder, setup, place } = await setUp()
    const { served } = await serving(setup, place)
    const { embedder, counts } = await client(folder)

    expect(await embedder.embed(texts, "query")).toEqual(await inProcess())
    expect(served).toEqual([texts])
    expect(counts).toEqual({ local: 0, started: 0 })

    const through: Embedder = await openEmbedder(tiny, fixtures, { threads: 1, engine: { env } })
    cleanups.push(() => through.close())
    expect(await through.embed(texts, "query")).toEqual(await inProcess())
    expect(served).toEqual([texts, texts])
  })

  it("**keeps passages in-process**, so a sync never queues the searches behind it", async () => {
    const { folder, setup, place } = await setUp()
    const { served } = await serving(setup, place)
    const { embedder, counts } = await client(folder)

    expect(await embedder.embed(texts, "passage")).toEqual(await inProcess("passage"))
    expect(served).toEqual([])
    expect(counts.local).toBe(1)
  })

  it("records its pid, version and model key in a 0600 lock beside a 0600 socket in a 0700 folder", async () => {
    const { folder, setup, place } = await setUp()
    await serving(setup, place)
    expect(JSON.parse(readFileSync(place.lock, "utf8"))).toEqual({
      pid: process.pid,
      version: setup.version,
      key: setup.key,
    })
    const { statSync } = await import("node:fs")
    expect(statSync(folder).mode & 0o777).toBe(0o700)
    expect(statSync(place.socket).mode & 0o777).toBe(0o600)
    expect(statSync(place.lock).mode & 0o777).toBe(0o600)
  })

  it("**stops on a request for another version or model**, leaving neither socket nor lock", async () => {
    const { setup, place } = await setUp()
    const { worker } = await serving(setup, place)

    expect(await askWorker(place.socket, { version: "0.0.0", key: setup.key, kind: "query", texts: ["cat"] })).toEqual({
      mismatch: true,
    })
    await worker.stopped
    expect(existsSync(place.socket)).toBe(false)
    expect(existsSync(place.lock)).toBe(false)
  })

  it("**stops when idle**, and a request keeps it alive", async () => {
    const { setup, place } = await setUp(300)
    const { worker } = await serving(setup, place)
    let stopped = false
    void worker.stopped.then(() => {
      stopped = true
    })
    await new Promise((resolve) => setTimeout(resolve, 200))
    await askWorker(place.socket, { version: setup.version, key: setup.key, kind: "query", texts: ["cat"] })
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(stopped).toBe(false)
    await worker.stopped
    expect(existsSync(place.lock)).toBe(false)
  })

  it("leaves the place to a worker that holds the lock", async () => {
    const { setup, place } = await setUp()
    writeFileSync(place.lock, JSON.stringify({ pid: 1, version: setup.version, key: setup.key }))
    expect(await serveEmbedWorker(setup, place, { open: openLocalEmbedder, running: () => true })).toBeUndefined()
    expect(JSON.parse(readFileSync(place.lock, "utf8")).pid).toBe(1)
  })

  it("takes over the lock and socket of a worker that is gone", async () => {
    const { folder, setup, place } = await setUp()
    writeFileSync(place.lock, JSON.stringify({ pid: 1, version: setup.version, key: setup.key }))
    writeFileSync(place.socket, "")
    await serving(setup, place)
    const { embedder, counts } = await client(folder)
    expect(await embedder.embed(texts, "query")).toEqual(await inProcess())
    expect(counts.local).toBe(0)
  })
})

unix("the client falls back to the in-process model", () => {
  it("**with no worker**, and starts one on the first query only", async () => {
    const { folder } = await setUp()
    const { embedder, counts } = await client(folder)
    expect(await embedder.embed(texts, "passage")).toEqual(await inProcess("passage"))
    expect(counts).toEqual({ local: 1, started: 0 })
    expect(await embedder.embed(texts, "query")).toEqual(await inProcess())
    await embedder.embed(texts, "query")
    expect(counts).toEqual({ local: 1, started: 1 })
  })

  it("**with a socket left by a dead worker**", async () => {
    const { folder, place } = await setUp()
    writeFileSync(place.socket, "")
    const { embedder, counts } = await client(folder)
    expect(await embedder.embed(texts, "query")).toEqual(await inProcess())
    expect(counts).toEqual({ local: 1, started: 1 })
  })

  it("**with a worker that stops answering**, and stays in-process after", async () => {
    const { folder, setup, place } = await setUp()
    let calls = 0
    await listening(place.socket, () => {
      calls += 1
      return calls === 1 ? '{"vectors":[]}\n' : undefined
    })
    const { embedder, counts } = await client(folder, { replyMs: 100 })
    expect(setup.key).toBeTruthy()
    const started = Date.now()
    expect(await embedder.embed(texts, "query")).toEqual(await inProcess())
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(await embedder.embed(texts, "query")).toEqual(await inProcess())
    expect({ calls, ...counts }).toEqual({ calls: 2, local: 1, started: 0 })
  })

  it("**with a busy worker**: loads the model here after a short wait, and the first answer wins", async () => {
    const { folder, place } = await setUp()
    await listening(place.socket, (line) => (JSON.parse(line).texts.length === 0 ? '{"vectors":[]}\n' : undefined))
    const { embedder, counts } = await client(folder, { hedgeMs: 50, replyMs: 5_000 })
    const started = Date.now()
    expect(await embedder.embed(texts, "query")).toEqual(await inProcess())
    expect(Date.now() - started).toBeLessThan(3_000)
    expect(counts.local).toBe(1)
  })

  it.each([
    ["the wrong count", '{"vectors":[[1,0,0,0]]}'],
    ["the wrong length", '{"vectors":[[1,0,0],[1,0,0],[1,0,0]]}'],
    ["a value that is not a number", '{"vectors":[[1,0,0,0],[1,0,0,0],[null,0,0,0]]}'],
    ["not unit vectors", '{"vectors":[[2,0,0,0],[1,0,0,0],[1,0,0,0]]}'],
    ["an error", '{"error":"broken"}'],
    ["a line that is not JSON", "garbage"],
  ])("**with an answer of %s**", async (_, garbage) => {
    const { folder, place } = await setUp()
    await listening(place.socket, (line) => (JSON.parse(line).texts.length === 0 ? '{"vectors":[]}\n' : `${garbage}\n`))
    const { embedder, counts } = await client(folder)
    expect(await embedder.embed(texts, "query")).toEqual(await inProcess())
    expect(counts.local).toBe(1)
  })
})

unix("where the worker may listen", () => {
  it("**nowhere without XDG_RUNTIME_DIR**, or with a relative one", () => {
    expect(embedWorker({ WIRECAT_EMBED_WORKER: "1" })).toBeUndefined()
    expect(embedWorker({ WIRECAT_EMBED_WORKER: "1", XDG_RUNTIME_DIR: "run" })).toBeUndefined()
  })

  it("**nowhere when its folder is open to others**", () => {
    const dir = runtimeDir()
    mkdirSync(join(dir, "wirecat"))
    chmodSync(join(dir, "wirecat"), 0o755)
    expect(embedWorker({ WIRECAT_EMBED_WORKER: "1", XDG_RUNTIME_DIR: dir })).toBeUndefined()
  })

  it("**nowhere when XDG_RUNTIME_DIR cannot be written**", () => {
    const dir = runtimeDir()
    chmodSync(dir, 0o500)
    cleanups.push(() => chmodSync(dir, 0o700))
    expect(embedWorker({ WIRECAT_EMBED_WORKER: "1", XDG_RUNTIME_DIR: dir })).toBeUndefined()
  })

  it("**nowhere when switched off, or in a test that did not switch it on**", () => {
    const dir = runtimeDir()
    expect(embedWorker({ WIRECAT_EMBED_WORKER: "0", XDG_RUNTIME_DIR: dir })).toBeUndefined()
    expect(embedWorker({ XDG_RUNTIME_DIR: dir })).toBeUndefined()
    expect(embedWorker({ WIRECAT_EMBED_WORKER: "1", XDG_RUNTIME_DIR: dir })).toBe(join(dir, "wirecat"))
  })

  it("names a different worker for another thread count or a changed model file", async () => {
    const folders = await meaningFolders({})
    const one = workerSetup(tiny, fixtures, 1, folders, {}, 1)?.key
    expect(workerSetup(tiny, fixtures, 2, folders, {}, 1)?.key).not.toBe(one)
    expect(workerSetup({ ...tiny, id: "missing" }, fixtures, 1, folders, {}, 1)).toBeUndefined()
  })

  it("starts a worker for a GGUF model without locating the ONNX engines, which would install them", async () => {
    const directory = runtimeDir()
    const gguf: TextModel = { ...tiny, id: "tiny-gguf", onnx: undefined, gguf: "tiny.gguf" }
    mkdirSync(join(directory, gguf.id))
    writeFileSync(join(directory, gguf.id, "tiny.gguf"), "one")
    let located = 0
    locateMeaningEngine(async () => {
      located += 1
      throw new Error("no engines here")
    })
    cleanups.push(() => locateMeaningEngine(async () => ({ onnx: repository, tokenizers: repository })))
    const started: WorkerSetup[] = []
    const unit = Float32Array.from([1, 0, 0, 0])
    const embedder = await viaWorker(
      embedWorker({ XDG_RUNTIME_DIR: runtimeDir(), WIRECAT_EMBED_WORKER: "1" }) as string,
      gguf,
      directory,
      { threads: 1, idleMs: 60_000 },
      async () => ({ model: gguf, embed: async (asked) => asked.map(() => unit), close: async () => {} }),
      { start: (_place, setup) => void started.push(setup) },
    )
    expect(await embedder.embed(["cat"], "query")).toEqual([unit])
    expect(started.map(({ model }) => model.gguf)).toEqual(["tiny.gguf"])
    expect(located).toBe(0)
  })

  it("names a GGUF model's worker by its .gguf file, with no tokenizer.json beside it", async () => {
    const folders = await meaningFolders({})
    const directory = runtimeDir()
    const gguf: TextModel = { ...tiny, id: "tiny-gguf", onnx: undefined, gguf: "tiny.gguf" }
    mkdirSync(join(directory, gguf.id))
    writeFileSync(join(directory, gguf.id, "tiny.gguf"), "one")
    const one = workerSetup(gguf, directory, 1, folders, {}, 1)?.key
    expect(one).toBeDefined()
    writeFileSync(join(directory, gguf.id, "tiny.gguf"), "other")
    expect(workerSetup(gguf, directory, 1, folders, {}, 1)?.key).not.toBe(one)
  })

  it("reads only unit vectors of the asked count and length", () => {
    expect(vectorsOf({ vectors: [[0.6, 0.8]] }, 1, 2)).toEqual([Float32Array.from([0.6, 0.8])])
    expect(vectorsOf({ vectors: [] }, 0, 2)).toEqual([])
    expect(vectorsOf(undefined, 0, 2)).toBeUndefined()
    expect(vectorsOf({ mismatch: true }, 0, 2)).toBeUndefined()
  })
})
