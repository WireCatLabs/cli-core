import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { CliError } from "@wirecat/cli-base"
import { isTextModelInstalled, placedText, textModelsDirectory } from "../embeddings/embed.js"
import { modelRetry } from "../embeddings/engine.js"
import { DEFAULT_RERANK_MODEL, type RerankModel, rerankModel, type TextModel, textModel } from "../embeddings/models.js"
import { installNativeRuntime } from "../embeddings/onnx-runtime.js"
import {
  type ImageModel,
  imageModel,
  imageModelsDirectory,
  isImageModelInstalled,
  placedImage,
} from "../images/picture/models.js"
import { installFiles, megabytes } from "../speech/install.js"

export interface ModelDownloadOptions {
  env: NodeJS.ProcessEnv
  /** One line at a time: the size before the download, its progress, then the check. */
  progress?: (line: string) => void
  /** The model's bytes in place so far, of its total; not the ONNX Runtime fetched after it. */
  bytes?: (done: number, total: number) => void
}

export interface DownloadedModel<M> {
  model: M
  directory: string
}

const bytesOf = (model: { files: readonly { bytes: number }[] }) =>
  model.files.reduce((sum, file) => sum + file.bytes, 0)

/** A line every few seconds for a caller that draws no bar of its own: a 334 MB file is minutes on a slow line. */
const everyFewSeconds = (id: string, progress: (line: string) => void, every = 5_000) => {
  let last = Date.now()
  return (done: number, total: number) => {
    if (done === total || Date.now() - last < every) return
    last = Date.now()
    progress(`${id}: ${megabytes(done)} of ${megabytes(total)}`)
  }
}

/**
 * The native ONNX Runtime beside the text models, where this system has one. It only makes them faster, so a
 * failed download says why and the model is still installed, to run through WebAssembly.
 */
const nativeRuntime = async ({ env, progress = () => {} }: ModelDownloadOptions, retry: string): Promise<void> => {
  try {
    await installNativeRuntime({ env, progress, retry })
  } catch (error) {
    progress(
      `ONNX Runtime not installed (${error instanceof Error ? error.message : String(error)}); models run through WebAssembly`,
    )
  }
}

/**
 * The text embedding model into the shared models folder, checked against the sha256 this version expects and
 * loaded once on a word. Nothing is downloaded when it is already there; it is still loaded.
 */
export const downloadTextModel = async (
  id: string,
  {
    env,
    progress = () => {},
    bytes,
    reranker = DEFAULT_RERANK_MODEL,
  }: ModelDownloadOptions & {
    acceptTerms?: boolean
    /** The reranker fetched with it, `off` for none: the `search_reranker` setting. */
    reranker?: string
  },
): Promise<DownloadedModel<TextModel>> => {
  const model = textModel(id, env)
  const directory = textModelsDirectory(env)
  if (!isTextModelInstalled(model, directory)) {
    progress(`${model.id}: ${megabytes(bytesOf(model))} from Hugging Face`)
    await installFiles(placedText(model, directory), { progress, bytes: bytes ?? everyFewSeconds(model.id, progress) })
  }
  // The licence asks for a notice with each copy, not for a click: it is kept beside the files.
  if (model.notice) writeFileSync(join(directory, model.id, "NOTICE"), `${model.notice}\n`)
  const engine = { env, progress, retry: modelRetry(model.id, undefined) }
  if (!model.gguf) await nativeRuntime({ env, progress }, engine.retry)
  progress(`${model.id}: loading it once to check it works`)
  const { openEmbedder } = await import("../embeddings/embed.js")
  const embedder = await openEmbedder(model, directory, { engine })
  try {
    const [vector] = await embedder.embed(["check"], "query")
    if (vector?.length !== model.dims)
      throw new CliError("invalid_response", `${model.id} gave a vector of the wrong size`)
  } finally {
    await embedder.close()
  }
  // `search all` reranks its first messages with it, and skips that while it is missing: fetched here, a search that
  // reads meaning also gets the better order.
  if (reranker !== "off")
    try {
      await downloadRerankModel(reranker, { env, progress, bytes: everyFewSeconds(reranker, progress) })
    } catch (error) {
      progress(
        `${reranker} not installed (${error instanceof Error ? error.message : String(error)}); search all keeps its order until \`models download ${reranker}\``,
      )
    }
  return { model, directory }
}

/** A reranker, the same way as {@link downloadTextModel}, into the same folder. */
export const downloadRerankModel = async (
  id: string,
  { env, progress = () => {}, bytes }: ModelDownloadOptions,
): Promise<DownloadedModel<RerankModel>> => {
  const model = rerankModel(id)
  const directory = textModelsDirectory(env)
  if (!isTextModelInstalled(model, directory)) {
    progress(`${model.id}: ${megabytes(bytesOf(model))} from Hugging Face`)
    await installFiles(placedText(model, directory), { progress, ...(bytes ? { bytes } : {}) })
  }
  const engine = { env, progress, retry: modelRetry(model.id, undefined) }
  await nativeRuntime({ env, progress }, engine.retry)
  progress(`${model.id}: loading it once to check it works`)
  const { openReranker } = await import("../embeddings/rerank.js")
  const reranker = await openReranker(model, directory, { engine })
  try {
    await reranker.score("check", ["check"])
  } finally {
    await reranker.close()
  }
  return { model, directory }
}

/** The picture model, the same way as {@link downloadTextModel}. */
export const downloadImageModel = async (
  id: string,
  { env, progress = () => {}, bytes }: ModelDownloadOptions,
): Promise<DownloadedModel<ImageModel>> => {
  const model = imageModel(id)
  const directory = imageModelsDirectory(env)
  if (!isImageModelInstalled(model, directory)) {
    progress(`${model.id}: ${megabytes(bytesOf(model))} from Hugging Face`)
    await installFiles(placedImage(model, directory), { progress, ...(bytes ? { bytes } : {}) })
  }
  progress(`${model.id}: loading it once to check it works`)
  const { openPictureEmbedder } = await import("../images/picture/embedder.js")
  const embedder = await openPictureEmbedder(model, directory, {
    engine: { env, progress, retry: modelRetry(model.id, undefined, "images models download") },
  })
  try {
    const vector = await embedder.embedQuery("check")
    if (vector.length !== model.dims)
      throw new CliError("invalid_response", `${model.id} gave a vector of the wrong size`)
  } finally {
    await embedder.close()
  }
  return { model, directory }
}
