import { mkdirSync, mkdtempSync, readFileSync, truncateSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { isTextModelInstalled, placedText, textModelsDirectory } from "../embeddings/embed.js"
import { DEFAULT_RERANK_MODEL, rerankModel, textModel } from "../embeddings/models.js"
import { imageModel, imageModelsDirectory, placedImage } from "../images/picture/models.js"
import { downloadImageModel, downloadTextModel } from "./model-downloads.js"

let dims = { text: 0, image: 0 }
const fetched: string[] = []

vi.mock("../embeddings/embed.js", async (original) => ({
  ...(await original<typeof import("../embeddings/embed.js")>()),
  openEmbedder: async () => ({
    embed: async () => [new Float32Array(dims.text)],
    close: async () => {},
  }),
}))
const reranking = vi.hoisted(() => ({ fails: false }))
vi.mock("../embeddings/rerank.js", () => ({
  openReranker: async () => {
    if (reranking.fails) throw new Error("no memory")
    return { score: async () => [0], close: async () => {} }
  },
}))
vi.mock("../images/picture/embedder.js", () => ({
  openPictureEmbedder: async () => ({
    embedQuery: async () => new Float32Array(dims.image),
    close: async () => {},
  }),
}))
vi.mock("../speech/install.js", async (original) => ({
  ...(await original<typeof import("../speech/install.js")>()),
  installFiles: async (files: [{ name: string; bytes: number }, string][]) => {
    for (const [file, path] of files) {
      fetched.push(file.name)
      sized(path, file.bytes)
    }
  },
}))

const runtime = vi.hoisted(() => ({ fails: false, calls: 0 }))
vi.mock("../embeddings/onnx-runtime.js", () => ({
  installNativeRuntime: async () => {
    runtime.calls++
    if (runtime.fails) throw new Error("HTTP 503")
    return undefined
  },
}))

/** A sparse file at the pinned size — what the installed check reads — without writing hundreds of MB. */
const sized = (path: string, bytes: number) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, "")
  truncateSync(path, bytes)
}

const freshEnv = () => ({ WIRECAT_STATE_DIR: mkdtempSync(join(tmpdir(), "model-downloads-")) })

beforeEach(() => {
  fetched.length = 0
  reranking.fails = false
  runtime.fails = false
  runtime.calls = 0
  dims = { text: textModel("e5-small").dims, image: imageModel("clip-b32").dims }
})

describe("downloadTextModel", () => {
  it("downloads a missing model into the shared folder, then fetches nothing it already has", async () => {
    const env = freshEnv()
    const progress = vi.fn()
    const { model, directory } = await downloadTextModel("e5-small", { env, progress, reranker: "off" })

    expect([model.id, directory]).toEqual(["e5-small", textModelsDirectory(env)])
    expect(fetched).toEqual(model.files.map((file) => file.name))
    expect(progress).toHaveBeenCalledWith(expect.stringContaining("from Hugging Face"))

    fetched.length = 0
    await downloadTextModel("e5-small", { env, reranker: "off" })
    expect(fetched).toEqual([])
  })

  it("fetches the default reranker with it, so search all reorders its messages from the first search", async () => {
    const env = freshEnv()
    const progress = vi.fn()

    await downloadTextModel("e5-small", { env, progress })

    const words = textModel("e5-small").files.map((file) => file.name)
    const reranker = rerankModel(DEFAULT_RERANK_MODEL)
    expect(fetched).toEqual([...words, ...reranker.files.map((file) => file.name)])
    expect(isTextModelInstalled(reranker, textModelsDirectory(env))).toBe(true)
    expect(progress).toHaveBeenCalledWith(
      expect.stringMatching(new RegExp(`^${reranker.id}: \\d+ MB from Hugging Face`)),
    )
  })

  it("keeps the embedding model when the reranker fails, and says how to fetch it again", async () => {
    reranking.fails = true
    const progress = vi.fn()

    const { model } = await downloadTextModel("e5-small", { env: freshEnv(), progress })

    expect(model.id).toBe("e5-small")
    expect(progress).toHaveBeenCalledWith(
      `${DEFAULT_RERANK_MODEL} not installed (no memory); search all keeps its order until \`models download ${DEFAULT_RERANK_MODEL}\``,
    )
  })

  it("also fetches the native ONNX Runtime, and still installs the model when that fails", async () => {
    runtime.fails = true
    const progress = vi.fn()

    const { model } = await downloadTextModel("e5-small", { env: freshEnv(), progress, reranker: "off" })

    expect(model.id).toBe("e5-small")
    expect(runtime.calls).toBe(1)
    expect(progress).toHaveBeenCalledWith("ONNX Runtime not installed (HTTP 503); models run through WebAssembly")
  })

  it("downloads a model under its own licence without asking, and keeps its NOTICE beside the files", async () => {
    dims.text = textModel("embeddinggemma").dims
    const env = freshEnv()
    const { model, directory } = await downloadTextModel("embeddinggemma", { env, reranker: "off" })

    expect(fetched).toEqual(model.files.map((file) => file.name))
    expect(readFileSync(join(directory, "embeddinggemma", "NOTICE"), "utf8")).toContain(
      "Gemma is provided under and subject to the Gemma Terms of Use found at ai.google.dev/gemma/terms",
    )
  })

  it("fails a model that loads but gives vectors of the wrong size", async () => {
    const env = freshEnv()
    for (const [file, path] of placedText(textModel("e5-small"), textModelsDirectory(env))) sized(path, file.bytes)
    dims.text = 3
    await expect(downloadTextModel("e5-small", { env })).rejects.toThrow("wrong size")
  })
})

describe("downloadImageModel", () => {
  it("downloads a missing picture model, and checks the one already there", async () => {
    const env = freshEnv()
    const { model, directory } = await downloadImageModel("clip-b32", { env })

    expect([model.id, directory]).toEqual(["clip-b32", imageModelsDirectory(env)])
    expect(fetched).toEqual(model.files.map((file) => file.name))

    dims.image = 3
    await expect(downloadImageModel("clip-b32", { env })).rejects.toThrow("wrong size")
  })

  it("leaves a placed model as it is", async () => {
    const env = freshEnv()
    for (const [file, path] of placedImage(imageModel("clip-b32"), imageModelsDirectory(env))) sized(path, file.bytes)
    await downloadImageModel("clip-b32", { env })
    expect(fetched).toEqual([])
  })
})
