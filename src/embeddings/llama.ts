import { join } from "node:path"
import type { getLlama, Llama, LlamaEmbeddingContext, LlamaLogLevel, LlamaModel } from "node-llama-cpp"
import type { Embedder } from "./embed.js"
import { type EngineContext, modelRetry } from "./engine.js"
import type { TextModel } from "./models.js"

const LLAMA = "node-llama-cpp"

export type GetLlama = typeof getLlama

/** node-llama-cpp from its engine folder, installed the first time a GGUF model loads. */
export const installedLlama = async ({ env, retry, progress, fetch }: EngineContext): Promise<GetLlama> => {
  const { ENGINE_PINS } = await import("../engines/pins.js")
  const { engineMissingError, ensureEngine, importFromEngine } = await import("../engines/install.js")
  const state = await ensureEngine(ENGINE_PINS[LLAMA], {
    retry: retry ?? "models download",
    ...(env ? { env } : {}),
    ...(progress ? { progress } : {}),
    ...(fetch ? { fetch } : {}),
  })
  if (state.status === "engine-missing") throw engineMissingError(state)
  return (await importFromEngine<{ getLlama: GetLlama }>(state.folder, LLAMA)).getLlama
}

interface Loaded {
  llama: Llama
  model: LlamaModel
  context: LlamaEmbeddingContext
}

/**
 * The best GPU llama.cpp finds (Vulkan, Metal), else its CPU build, both from the same GGUF file: a GPU that fails to
 * load the model also falls back to the CPU, never to ONNX, whose vectors are another space (cosine 0.94-0.97).
 */
const load = async (getLlama: GetLlama, path: string, threads: number, tokens: number): Promise<Loaded> => {
  // Never build from source and never download: a missing binary is an error, not a compiler run.
  const open = async (gpu: "auto" | false): Promise<Loaded> => {
    const llama = await getLlama({ gpu, build: "never", skipDownload: true, logLevel: "error" as LlamaLogLevel })
    try {
      const model = await llama.loadModel({ modelPath: path, gpuLayers: gpu === false ? 0 : "max" })
      const context = await model.createEmbeddingContext({ contextSize: tokens, threads })
      return { llama, model, context }
    } catch (error) {
      await llama.dispose()
      throw error
    }
  }
  try {
    return await open("auto")
  } catch {
    return await open(false)
  }
}

export const openLlamaEmbedder = async (
  model: TextModel & { gguf: string },
  directory: string,
  { threads, engine = {} }: { threads: number; engine?: EngineContext | undefined },
  getLlama?: GetLlama,
): Promise<Embedder> => {
  const retry = engine.retry ?? modelRetry(model.id, undefined)
  const found = getLlama ?? (await installedLlama({ ...engine, retry }))
  const path = join(directory, model.id, model.gguf)
  const { llama, model: weights, context } = await load(found, path, threads, model.maxTokens)
  return {
    model,
    embed: async (texts, kind) => {
      const vectors: Float32Array[] = []
      for (const text of texts) {
        // The same tokens a string gives; llama.cpp adds the start and end tokens and needs the input below its context.
        const tokens = weights.tokenize(`${model.prefix[kind]}${text}`)
        const { vector } = await context.getEmbeddingFor(tokens.slice(0, model.maxTokens - 3))
        const length = Math.hypot(...vector) || 1
        vectors.push(Float32Array.from(vector, (value) => value / length))
      }
      return vectors
    },
    close: async () => {
      await context.dispose()
      await weights.dispose()
      await llama.dispose()
    },
  }
}
