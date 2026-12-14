import { readFileSync } from "node:fs"
import { availableParallelism } from "node:os"
import { basename, join } from "node:path"
import { setImmediate } from "node:timers/promises"
import { filesPresent, sharedModelsDirectory } from "../speech/install.js"
import { type EngineContext, meaningEngine } from "./engine.js"
import type { TextModel } from "./models.js"
import { openSession } from "./onnx-runtime.js"
import type { Reranker } from "./rerank.js"
import { loadTokenizer } from "./tokenizer-cache.js"

export const textModelsDirectory = (env: NodeJS.ProcessEnv = process.env): string => sharedModelsDirectory("text", env)

export const placedText = (model: Pick<TextModel, "id" | "files">, directory: string) =>
  model.files.map((file) => [file, join(directory, model.id, file.name)] as [typeof file, string])

export const isTextModelInstalled = (model: Pick<TextModel, "id" | "files">, directory: string): boolean =>
  filesPresent(placedText(model, directory))

/** Past 8 threads one session gains nothing; Bun takes 1 unless told (`2026-10-02-embeddings.md`). */
export const defaultThreads = (): number => Math.min(8, availableParallelism())

export type Kind = "query" | "passage"

export interface Embedder {
  readonly model: TextModel
  /** One unit vector per text, in order. */
  embed(texts: string[], kind: Kind): Promise<Float32Array[]>
  close(): Promise<void>
}

/**
 * Models a long-running process keeps open between searches — the MCP server, where loading one costs
 * ~1 s a call. One no search has used for `idleMs` is closed, and the next search loads it again: e5-small
 * holds ~1 GB, for as long as an agent's session lasts otherwise. Whoever makes it closes it; a one-shot
 * command never makes one.
 */
export interface WarmEmbedders {
  get(key: string, open: () => Promise<Embedder>): Promise<Embedder>
  reranker(key: string, open: () => Promise<Reranker>): Promise<Reranker>
  close(): Promise<void>
}

export const WARM_IDLE_MS = 10 * 60_000

type Queue = ReturnType<typeof queue>

/** One search's models, so the parts of a search that need the same model load it once; closed when it ends. */
export const runEmbedders = (): Pick<WarmEmbedders, "get" | "close"> => {
  const held = new Map<string, Promise<Embedder>>()
  return {
    get: (key, open) => {
      const one = held.get(key) ?? open()
      held.set(key, one)
      return one
    },
    close: async () => {
      await Promise.allSettled([...held.values()].map(async (one) => (await one).close()))
    },
  }
}

/** A process that keeps its own models warm (the MCP server) gains nothing from the worker and would hold the model twice. */
let keepsOwnModels = false

export const warmEmbedders = ({ idleMs = WARM_IDLE_MS }: { idleMs?: number } = {}): WarmEmbedders => {
  keepsOwnModels = true
  return holder(idleMs)
}

let processModels: WarmEmbedders | undefined

/** The holder `keepModelsWarm` made for this process, while it is open. */
export const warmModels = (): WarmEmbedders | undefined => processModels

/**
 * For a long-running process whose commands are handed no holder (wcat's MCP server, a CLI's command server for
 * Desktop): a query's model and the reranker open once, each in a child process, and close after `idleMs` unused.
 * The warm embedding worker still answers queries where it runs; this covers where it cannot (no `XDG_RUNTIME_DIR`,
 * Windows, `WIRECAT_EMBED_WORKER=0`) and the reranker, which the worker does not hold.
 */
export const keepModelsWarm = ({ idleMs = WARM_IDLE_MS }: { idleMs?: number } = {}): WarmEmbedders => {
  const models = holder(idleMs)
  processModels = models
  return {
    ...models,
    close: async () => {
      if (processModels === models) processModels = undefined
      await models.close()
    },
  }
}

const holder = (idleMs: number): WarmEmbedders => {
  const held = new Map<string, Promise<{ close(): Promise<void> }>>()
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  const running = new Map<string, number>()
  const drop = (key: string) => {
    const one = held.get(key)
    held.delete(key)
    clearTimeout(timers.get(key))
    timers.delete(key)
    return one
  }
  const rearm = (key: string) => {
    clearTimeout(timers.get(key))
    const timer = setTimeout(() => {
      // A search still running rearms the clock when it ends.
      if (running.get(key)) return
      drop(key)
        ?.then((one) => one.close())
        .catch(() => {})
    }, idleMs)
    // The MCP server exits when its client goes; a timer must not hold it open.
    timer.unref?.()
    timers.set(key, timer)
  }
  const hold = <T extends { close(): Promise<void> }>(
    key: string,
    open: () => Promise<T>,
    serial: (one: T, run: Queue) => T,
  ): Promise<T> => {
    let opening = held.get(key) as Promise<T> | undefined
    if (!opening) {
      const started = open().then((one) =>
        serial(
          one,
          queue({
            starts: () => running.set(key, (running.get(key) ?? 0) + 1),
            ends: () => {
              running.set(key, (running.get(key) ?? 1) - 1)
              rearm(key)
            },
          }),
        ),
      )
      held.set(key, started)
      // A model not downloaded yet must not stay refused once it is.
      started.catch(() => {
        if (held.get(key) === started) drop(key)
      })
      opening = started
    }
    rearm(key)
    return opening
  }
  return {
    get: (key, open) =>
      hold(key, open, (embedder, run) => ({
        model: embedder.model,
        embed: (texts, kind) => run.next(() => embedder.embed(texts, kind)),
        close: run.closing(() => embedder.close()),
      })),
    reranker: (key, open) =>
      hold(key, open, (reranker, run) => ({
        model: reranker.model,
        score: (question, passages) => run.next(() => reranker.score(question, passages)),
        close: run.closing(() => reranker.close()),
      })),
    close: async () => {
      const all = [...held.keys()].map(drop)
      await Promise.allSettled(all.map(async (one) => (await one)?.close()))
    },
  }
}

/** Two MCP calls may arrive at once; a session is not documented to take overlapping runs. */
const queue = ({ starts, ends }: { starts: () => void; ends: () => void }) => {
  let last: Promise<unknown> = Promise.resolve()
  return {
    next: <R>(work: () => Promise<R>): Promise<R> => {
      starts()
      const next = last.then(work)
      last = next.then(ends, ends)
      return next
    },
    /** Closing waits for the run in progress. */
    closing: (close: () => Promise<void>) => async (): Promise<void> => {
      await last
      await close()
    },
  }
}

/** A text longer than the model's limit keeps its beginning and the closing special token. */
export const truncated = (ids: number[], max: number): number[] =>
  ids.length <= max ? ids : [...ids.slice(0, max - 1), ids.at(-1) as number]

export const unit = (vector: Float32Array): Float32Array => {
  let sum = 0
  for (const value of vector) sum += value * value
  const length = Math.sqrt(sum)
  return length === 0 ? vector : vector.map((value) => value / length)
}

/**
 * Texts that go into one run, by index: the same token count only, since a padded row drifts (EmbeddingGemma's lowest
 * cosine fell to 0.9998 on short texts, `performance/search/embedding-speed` in cli-testing) and same-length rows
 * give a single run's vector (0.99999). Up to `rows` texts and `tokens` tokens a run, so a batch of long documents
 * does not hold one run's memory several times over. Only models marked `batches` get more than one row.
 */
export const sameLength = (ids: number[][], { rows = 32, tokens = 8_192 } = {}): number[][] => {
  const byCount = new Map<number, number[]>()
  ids.forEach((one, index) => {
    const group = byCount.get(one.length) ?? []
    group.push(index)
    byCount.set(one.length, group)
  })
  return [...byCount].flatMap(([count, group]) => {
    const size = Math.max(1, Math.min(rows, Math.floor(tokens / Math.max(1, count))))
    return Array.from({ length: Math.ceil(group.length / size) }, (_, at) => group.slice(at * size, (at + 1) * size))
  })
}

/** The mean over a single text's tokens: same-length rows only, so no padding to mask. */
export const meanOf = (data: Float32Array, tokens: number, dims: number): Float32Array => {
  const mean = new Float32Array(dims)
  for (let token = 0; token < tokens; token++) {
    for (let dim = 0; dim < dims; dim++)
      mean[dim] = (mean[dim] as number) + (data[token * dims + dim] as number) / tokens
  }
  return mean
}

/** A model's tokenizer and ONNX session, from its folder. */
export const loadModel = async (
  model: { id: string; onnx?: string | undefined; externalData?: string | undefined },
  directory: string,
  threads: number,
  engine: EngineContext = {},
  { spinning = true }: { spinning?: boolean } = {},
) => {
  if (!model.onnx) throw new Error(`${model.id} names no ONNX file`)
  const { Tokenizer, folders } = await meaningEngine(engine)
  const path = (name: string) => join(directory, model.id, name)
  const tokenizer = loadTokenizer(Tokenizer, join(directory, model.id), folders.tokenizers)
  const { ort, session } = await openSession(
    readFileSync(path(model.onnx)),
    threads,
    {
      spinning,
      ...(model.externalData
        ? { externalData: [{ path: basename(model.externalData), data: readFileSync(path(model.externalData)) }] }
        : {}),
    },
    engine,
  )
  return { ort, tokenizer, session }
}

export interface EmbedderOptions {
  threads?: number
  engine?: EngineContext
}

/**
 * The model through the warm embedding worker when one answers, otherwise loaded here as before
 * ([embed-worker.ts](./embed-worker.ts)).
 */
export const openEmbedder = async (
  model: TextModel,
  directory: string,
  options: EmbedderOptions = {},
): Promise<Embedder> => {
  if (keepsOwnModels) return openLocalEmbedder(model, directory, options)
  const { embedWorker, viaWorker } = await import("./embed-worker.js")
  const folder = embedWorker(options.engine?.env ?? process.env)
  if (!folder)
    return processModels
      ? warmQueries(processModels, model, directory, options)
      : openLocalEmbedder(model, directory, options)
  const { threads = defaultThreads(), engine } = options
  return viaWorker(folder, model, directory, { threads, engine, idleMs: WARM_IDLE_MS }, () =>
    openLocalEmbedder(model, directory, { threads, ...(engine ? { engine } : {}) }),
  )
}

/**
 * A model a search's holder keeps. In the messenger MCP server it runs in a child process, as the messages lane's does
 * under the same key: whichever lane opens it first, the server holds one copy, and closing it gives the memory back.
 */
export const openHeldEmbedder = async (
  model: TextModel,
  directory: string,
  options: EmbedderOptions & { threads: number },
): Promise<Embedder> =>
  keepsOwnModels
    ? (await import("./process.js")).openProcess(model, directory, options)
    : openEmbedder(model, directory, options)

/** Queries through the process's warm model; passages stay here, so a sync's batches never queue a search behind them. */
const warmQueries = (
  warm: WarmEmbedders,
  model: TextModel,
  directory: string,
  { threads = defaultThreads(), engine }: EmbedderOptions,
): Embedder => {
  const options = { threads, ...(engine ? { engine } : {}) }
  let own: Promise<Embedder> | undefined
  return {
    model,
    embed: async (texts, kind) => {
      if (kind !== "query") {
        own ??= openLocalEmbedder(model, directory, options)
        return (await own).embed(texts, kind)
      }
      const shared = await warm.get(`query:${model.id}:${directory}`, async () =>
        (await import("./process.js")).openProcess(model, directory, options),
      )
      return shared.embed(texts, kind)
    },
    close: async () => {
      if (own) await (await own).close()
    },
  }
}

/** The model loaded in this process. */
export const openLocalEmbedder = async (
  model: TextModel,
  directory: string,
  { threads = defaultThreads(), engine }: EmbedderOptions = {},
): Promise<Embedder> => {
  const { gguf } = model
  if (gguf) return (await import("./llama.js")).openLlamaEmbedder({ ...model, gguf }, directory, { threads, engine })
  const { ort, tokenizer, session } = await loadModel(model, directory, threads, engine)
  const typeIds = session.inputNames.includes("token_type_ids")
  const input = session.inputMetadata.find((one) => one.name === "input_ids")
  const rows = !model.batches || (input?.isTensor && input.shape[0] === 1) ? 1 : undefined

  /** Texts of one token count, so no row is padded and each vector is the one a run of its own gives. */
  const run = async (rows: number[][]): Promise<Float32Array[]> => {
    const tokens = rows[0]?.length ?? 0
    const shape = [rows.length, tokens]
    const feeds: Record<string, InstanceType<typeof ort.Tensor>> = {
      input_ids: new ort.Tensor("int64", BigInt64Array.from(rows.flat(), BigInt), shape),
      attention_mask: new ort.Tensor("int64", new BigInt64Array(rows.length * tokens).fill(1n), shape),
    }
    if (typeIds) feeds.token_type_ids = new ort.Tensor("int64", new BigInt64Array(rows.length * tokens), shape)
    const output = await session.run(feeds)
    if (model.pooling === "sentence_embedding") {
      const data = output.sentence_embedding?.data as Float32Array
      const dims = data.length / rows.length
      return rows.map((_, row) => unit(data.slice(row * dims, (row + 1) * dims)))
    }
    const hidden = output.last_hidden_state
    if (!hidden) throw new Error(`${model.id} gave no last_hidden_state`)
    const data = hidden.data as Float32Array
    const dims = hidden.dims.at(-1) as number
    const width = tokens * dims
    return rows.map((_, row) => unit(meanOf(data.subarray(row * width, (row + 1) * width), tokens, dims)))
  }

  return {
    model,
    embed: async (texts, kind) => {
      const ids = texts.map((text) => truncated(tokenizer.encode(`${model.prefix[kind]}${text}`).ids, model.maxTokens))
      const vectors: Float32Array[] = new Array(texts.length)
      for (const group of sameLength(ids, rows ? { rows } : {})) {
        const found = await run(group.map((index) => ids[index] as number[]))
        group.forEach((index, row) => {
          vectors[index] = found[row] as Float32Array
        })
        // session.run settles without giving the event loop a turn: a 1,500-message rebuild held it for 270 s, and
        // no deadline, Ctrl-C or SIGTERM could act until it ended (slack-cli exited 9 once, after finishing).
        await setImmediate()
      }
      return vectors
    },
    close: () => session.release(),
  }
}
