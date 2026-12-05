/**
 * The warm embedding worker: one process per model that keeps the ONNX session open, so a one-shot command such as
 * `search all` embeds its query over a Unix socket instead of opening the session again (0.3–1.0 s a call, measured
 * 2026-12-05). It holds the model only, never a store, and speaks one request: texts in, vectors out.
 *
 * - The socket and its lock live in `$XDG_RUNTIME_DIR/wirecat/` (0700, the socket 0600), named by a hash of the
 *   cli-core version, the model, its folder, its files' sizes and times, the engines and the thread count: two of
 *   these never share a worker, and a changed model file names a new one.
 * - The first command that embeds a query starts it, detached, and still embeds in-process. Later ones use it.
 * - Anything wrong (no `XDG_RUNTIME_DIR`, a directory that is not private, no worker, a dead one, a slow one, an
 *   answer that is not the vectors asked for) falls back to the model loaded in-process, as before the worker.
 * - Passages stay in-process: a sync's batches would queue the searches behind them.
 * - It exits after `idleMs` without a request, on a request for another version or model key, and on SIGTERM.
 * - `WIRECAT_EMBED_WORKER=0` turns it off; tests run without it unless they set `WIRECAT_EMBED_WORKER=1`.
 */
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { linkSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createConnection, createServer, type Server, type Socket } from "node:net"
import { dirname, isAbsolute, join } from "node:path"
import { fileURLToPath } from "node:url"
import { carries } from "../background/processes.js"
import { privateDirectory } from "../background/relay.js"
import { sharedModelsDirectory } from "../speech/install.js"
import type { Embedder, Kind, openLocalEmbedder } from "./embed.js"
import { type EngineContext, type MeaningFolders, meaningFolders } from "./engine.js"
import type { TextModel } from "./models.js"

export const EMBED_WORKER_SWITCH = "WIRECAT_EMBED_WORKER"
/** In the worker's environment, so a recorded pid that the system gave to another process is not taken for it. */
const MARK = "WIRECAT_EMBED_WORKER_SOCKET"
const PROTOCOL = 1
/** Linux allows 108 bytes in a socket path, macOS 104. */
const MAX_SOCKET_PATH = 100
const MAX_LINE = 1024 * 1024
/** A local socket connects in well under a millisecond; a worker that takes longer is not one to wait for. */
export const CONNECT_MS = 200
/** Five parallel searches queue behind each other at 20–50 ms a query; past this, loading the model here is faster. */
export const REPLY_MS = 2_000
/** A query unanswered by then starts loading the model here too, and the first of the two answers. */
export const HEDGE_MS = 400
/** A model that has not opened by then never will; the worker gives its place up. */
const OPEN_MS = 120_000

const coreVersion = (() => {
  try {
    const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"))
    return typeof manifest.version === "string" ? manifest.version : "unknown"
  } catch {
    return "unknown"
  }
})()

export interface WorkerPlace {
  socket: string
  lock: string
}

export interface WorkerSetup {
  protocol: number
  version: string
  key: string
  model: TextModel
  directory: string
  threads: number
  folders: MeaningFolders
  idleMs: number
}

export interface WorkerRequest {
  version: string
  key: string
  kind: Kind
  texts: string[]
}

export type WorkerReply = { vectors: number[][] } | { mismatch: true } | { error: string }

const switchedOn = (env: NodeJS.ProcessEnv): boolean => {
  const value = env[EMBED_WORKER_SWITCH] ?? process.env[EMBED_WORKER_SWITCH]
  if (value === "0" || value === "off" || value === "false") return false
  if (value === "1" || value === "on" || value === "true") return true
  return (env.VITEST ?? process.env.VITEST) === undefined
}

/** The private folder the worker's socket goes in, or `undefined` when this process must embed on its own. */
export const embedWorker = (env: NodeJS.ProcessEnv = process.env): string | undefined => {
  if (process.platform === "win32" || !switchedOn(env)) return undefined
  const runtime = env.XDG_RUNTIME_DIR
  if (!runtime || !isAbsolute(runtime)) return undefined
  const folder = join(runtime, "wirecat")
  if (placeOf(folder, "0".repeat(16)).socket.length > MAX_SOCKET_PATH) return undefined
  try {
    privateDirectory(folder)
    return folder
  } catch {
    return undefined
  }
}

export const placeOf = (folder: string, key: string): WorkerPlace => {
  const name = join(folder, `embed-${key.slice(0, 16)}`)
  return { socket: `${name}.sock`, lock: `${name}.lock` }
}

const stamp = (path: string): string => {
  const { size, mtimeMs } = statSync(path)
  return `${size}:${mtimeMs}`
}

/** What the worker must agree on with its caller, or `undefined` when a model file is missing. */
export const workerSetup = (
  model: TextModel,
  directory: string,
  threads: number,
  folders: MeaningFolders,
  env: NodeJS.ProcessEnv,
  idleMs: number,
): WorkerSetup | undefined => {
  const at = (name: string) => join(directory, model.id, name)
  let files: string[]
  try {
    files = [model.onnx, model.externalData, "tokenizer.json"]
      .filter((name): name is string => name !== undefined)
      .map((name) => `${name}=${stamp(at(name))}`)
  } catch {
    return undefined
  }
  // Native or WebAssembly is chosen by what is installed here; the two do not give identical vectors.
  const runtime = sharedModelsDirectory("runtime", env)
  let runtimeStamp = "none"
  try {
    runtimeStamp = stamp(runtime)
  } catch {}
  const key = createHash("sha256")
    .update(
      JSON.stringify({
        protocol: PROTOCOL,
        version: coreVersion,
        model,
        directory,
        threads,
        folders,
        files,
        runtime,
        runtimeStamp,
      }),
    )
    .digest("hex")
  return { protocol: PROTOCOL, version: coreVersion, key, model, directory, threads, folders, idleMs }
}

/** One request on its own connection; `undefined` for no worker, a slow one, or a line that is not JSON. */
export const askWorker = (
  path: string,
  request: WorkerRequest,
  { connectMs = CONNECT_MS, replyMs = REPLY_MS }: { connectMs?: number; replyMs?: number } = {},
): Promise<unknown> =>
  new Promise((resolve) => {
    const socket = createConnection(path)
    let buffered = ""
    let timer = setTimeout(() => done(undefined), connectMs)
    const done = (reply: unknown) => {
      clearTimeout(timer)
      socket.destroy()
      resolve(reply)
    }
    socket.once("connect", () => {
      clearTimeout(timer)
      timer = setTimeout(() => done(undefined), replyMs)
      socket.write(`${JSON.stringify(request)}\n`)
    })
    socket.setEncoding("utf8")
    socket.on("data", (chunk: string) => {
      buffered += chunk
      const end = buffered.indexOf("\n")
      if (end < 0) {
        if (buffered.length > MAX_LINE) done(undefined)
        return
      }
      try {
        done(JSON.parse(buffered.slice(0, end)))
      } catch {
        done(undefined)
      }
    })
    socket.on("error", () => done(undefined))
    socket.on("close", () => done(undefined))
  })

/** The vectors asked for, or `undefined` for any other answer: a wrong count or length, or not unit vectors. */
export const vectorsOf = (reply: unknown, count: number, dims: number): Float32Array[] | undefined => {
  const vectors = (reply as { vectors?: unknown } | undefined)?.vectors
  if (!Array.isArray(vectors) || vectors.length !== count) return undefined
  const out: Float32Array[] = []
  for (const vector of vectors) {
    if (!Array.isArray(vector) || vector.length !== dims) return undefined
    let sum = 0
    for (const value of vector) {
      if (typeof value !== "number" || !Number.isFinite(value)) return undefined
      sum += value * value
    }
    if (Math.abs(Math.sqrt(sum) - 1) > 1e-3) return undefined
    out.push(Float32Array.from(vector))
  }
  return out
}

interface LockFile {
  pid: number
  version: string
  key: string
}

const readLockFile = (path: string): LockFile | undefined => {
  try {
    const lock = JSON.parse(readFileSync(path, "utf8")) as Partial<LockFile>
    return typeof lock.pid === "number" ? (lock as LockFile) : undefined
  } catch {
    return undefined
  }
}

const isWorker = (place: WorkerPlace) => (pid: number) => carries(pid, `${MARK}=${place.socket}`)

const WORKER_ENV =
  /^(PATH|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|LANG|LC_\w+|TZ|TMPDIR|XDG_\w+|WIRECAT_\w+|LD_LIBRARY_PATH)$/

/** Starts the worker unless one holds the lock (running, or still loading); never waits for it. */
export const startWorker = (
  place: WorkerPlace,
  setup: WorkerSetup,
  env: NodeJS.ProcessEnv,
  { running = isWorker(place) }: { running?: (pid: number) => boolean } = {},
): void => {
  const held = readLockFile(place.lock)
  if (held && running(held.pid)) return
  // Where the data folder and the native runtime are, and nothing else: the worker outlives the command by minutes,
  // and a token in the command's environment has no business there.
  const kept = Object.fromEntries(Object.entries(env).filter(([name]) => WORKER_ENV.test(name)))
  try {
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL("./worker.js", import.meta.url)), JSON.stringify({ setup, place })],
      // The worker outlives this command: an inherited stdout would hold the caller's pipe open until it exits.
      { detached: true, stdio: "ignore", cwd: "/", env: { ...kept, [MARK]: place.socket, [EMBED_WORKER_SWITCH]: "0" } },
    )
    child.on("error", () => {})
    child.unref()
  } catch {}
}

/**
 * The model through the worker when it answers now; otherwise loaded here, and the worker started by the first query
 * so the next command finds it. A sync, which embeds only passages, never starts one.
 */
export const viaWorker = async (
  folder: string,
  model: TextModel,
  directory: string,
  { threads, engine, idleMs }: { threads: number; engine?: EngineContext | undefined; idleMs: number },
  local: () => Promise<Embedder>,
  {
    start = startWorker,
    timeouts,
  }: { start?: typeof startWorker; timeouts?: { connectMs?: number; replyMs?: number; hedgeMs?: number } } = {},
): Promise<Embedder> => {
  const env = engine?.env ?? process.env
  let setup: WorkerSetup | undefined
  try {
    setup = workerSetup(model, directory, threads, await meaningFolders(engine), env, idleMs)
  } catch {
    setup = undefined
  }
  if (!setup) return local()
  const place = placeOf(folder, setup.key)
  const hello = { version: setup.version, key: setup.key }
  const answer = await askWorker(place.socket, { ...hello, kind: "query", texts: [] }, timeouts)
  if (!vectorsOf(answer, 0, model.dims)) {
    const embedder = await local()
    let started = false
    const begin = setup
    return {
      ...embedder,
      embed: async (texts, kind) => {
        const vectors = await embedder.embed(texts, kind)
        // After this command's own query, so the worker's model load does not compete with it.
        if (kind === "query" && !started) {
          started = true
          start(place, begin, env)
        }
        return vectors
      },
    }
  }
  let own: Promise<Embedder> | undefined
  const here = () => {
    own ??= local()
    return own
  }
  return {
    model,
    embed: async (texts, kind) => {
      if (kind !== "query" || own) return (await here()).embed(texts, kind)
      const asked = askWorker(place.socket, { ...hello, kind, texts }, timeouts).then((answer) =>
        vectorsOf(answer, texts.length, model.dims),
      )
      let timer: ReturnType<typeof setTimeout> | undefined
      const quick = await Promise.race([
        asked,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), timeouts?.hedgeMs ?? HEDGE_MS)
        }),
      ])
      clearTimeout(timer)
      if (quick) return quick
      // A busy worker may still answer first; the model loading here bounds the wait near today's cost.
      const loaded = here().then((embedder) => embedder.embed(texts, kind))
      return Promise.race([asked.then((vectors) => vectors ?? loaded), loaded])
    },
    close: async () => {
      if (own) await (await own).close()
    },
  }
}

/**
 * The lock appears with its content in one step (a link of a written file), so a worker starting at the same moment
 * never reads it empty. A dead holder's lock is replaced by a rename; two workers replacing it at once both
 * succeed, and `ownsLock` before listening leaves the place to the one whose lock stayed.
 */
const takeLock = (place: WorkerPlace, setup: WorkerSetup, running: (pid: number) => boolean): boolean => {
  const mine = `${place.lock}.${process.pid}`
  try {
    writeFileSync(mine, JSON.stringify({ pid: process.pid, version: setup.version, key: setup.key }), { mode: 0o600 })
    try {
      linkSync(mine, place.lock)
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false
    }
    const held = readLockFile(place.lock)
    if (held && running(held.pid)) return false
    renameSync(mine, place.lock)
    return true
  } catch {
    return false
  } finally {
    rmSync(mine, { force: true })
  }
}

const inodeOf = (path: string): number | undefined => {
  try {
    return statSync(path).ino
  } catch {
    return undefined
  }
}

const ownsLock = (place: WorkerPlace) => readLockFile(place.lock)?.pid === process.pid

const releaseLock = (place: WorkerPlace) => {
  if (ownsLock(place)) rmSync(place.lock, { force: true })
}

/** One request a connection: the first line, once. */
const firstLine = (socket: Socket, onLine: (line: string) => void) => {
  let buffered = ""
  socket.setEncoding("utf8")
  const read = (chunk: string) => {
    buffered += chunk
    const end = buffered.indexOf("\n")
    if (end >= 0) {
      socket.off("data", read)
      onLine(buffered.slice(0, end))
    } else if (buffered.length > MAX_LINE) socket.destroy()
  }
  socket.on("data", read)
}

const settlesWithin = <T>(work: Promise<T>, ms: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`not settled in ${ms} ms`)), ms)
    }),
  ]).finally(() => clearTimeout(timer))
}

const isRequest = (value: unknown): value is WorkerRequest => {
  const request = value as Partial<WorkerRequest> | null
  return (
    typeof request === "object" &&
    request !== null &&
    (request.kind === "query" || request.kind === "passage") &&
    Array.isArray(request.texts) &&
    request.texts.every((text) => typeof text === "string")
  )
}

export interface RunningWorker {
  /** Settles once the worker has stopped listening and closed its model. */
  stopped: Promise<void>
  stop: () => Promise<void>
}

/**
 * The worker itself: takes the lock, opens the model, listens, and answers until it stops. `undefined` when another
 * worker holds the lock or the model does not open; the caller then exits.
 */
export const serveEmbedWorker = async (
  setup: WorkerSetup,
  place: WorkerPlace,
  { open, running = isWorker(place) }: { open: typeof openLocalEmbedder; running?: (pid: number) => boolean },
): Promise<RunningWorker | undefined> => {
  privateDirectory(dirname(place.socket))
  if (!takeLock(place, setup, running)) return undefined
  let embedder: Embedder
  try {
    embedder = await settlesWithin(
      open(setup.model, setup.directory, { threads: setup.threads, engine: { folders: setup.folders } }),
      OPEN_MS,
    )
  } catch {
    releaseLock(place)
    return undefined
  }
  if (!ownsLock(place)) {
    await embedder.close().catch(() => {})
    return undefined
  }
  // The lock is ours, so a socket left here belongs to a worker that is gone.
  rmSync(place.socket, { force: true })
  let listening: number | undefined
  let last: Promise<unknown> = Promise.resolve()
  let idle: ReturnType<typeof setTimeout> | undefined
  let stopping: Promise<void> | undefined
  let stopped = () => {}
  const done = new Promise<void>((resolve) => {
    stopped = resolve
  })
  const server: Server = createServer((socket) => {
    socket.on("error", () => {})
    firstLine(socket, (line) => {
      const reply = (answer: WorkerReply) => {
        if (!socket.destroyed) socket.end(`${JSON.stringify(answer)}\n`)
      }
      let request: unknown
      try {
        request = JSON.parse(line)
      } catch {
        return socket.destroy()
      }
      const { version, key } = (request ?? {}) as Partial<WorkerRequest>
      if (version !== setup.version || key !== setup.key) {
        void stop()
        return reply({ mismatch: true })
      }
      if (!isRequest(request)) return reply({ error: "not a request" })
      rearm()
      if (request.texts.length === 0) return reply({ vectors: [] })
      const { texts, kind } = request
      const job = last.then(() => embedder.embed(texts, kind))
      last = job.catch(() => {})
      job.then(
        (vectors) => reply({ vectors: vectors.map((vector) => Array.from(vector)) }),
        (error: unknown) => reply({ error: error instanceof Error ? error.message : String(error) }),
      )
    })
  })
  const rearm = () => {
    clearTimeout(idle)
    idle = setTimeout(() => void stop(), setup.idleMs)
  }
  // The socket goes and the lock is given up before anything is awaited, so a worker started next owns both. Closing
  // the server unlinks its path, so a path another worker has taken since is left open, and the process exits.
  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      clearTimeout(idle)
      if (inodeOf(place.socket) === listening) {
        server.close()
        rmSync(place.socket, { force: true })
      }
      releaseLock(place)
      await last
      await embedder.close().catch(() => {})
      stopped()
    })()
    return stopping
  }
  const umask = process.umask(0o177)
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(place.socket, () => resolve())
    })
  } catch {
    releaseLock(place)
    await embedder.close().catch(() => {})
    return undefined
  } finally {
    process.umask(umask)
  }
  listening = inodeOf(place.socket)
  rearm()
  return { stopped: done, stop }
}
