import { mkdirSync, mkdtempSync, truncateSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { ServiceDeps } from "../services/deps.js"
import { rerankLane } from "../services/messages-rerank.js"
import { keepModelsWarm, openEmbedder, placedText, textModelsDirectory, warmModels } from "./embed.js"
import { rerankModel, type TextModel } from "./models.js"

const children = vi.hoisted(() => ({ embedders: { opened: 0, closed: 0 }, rerankers: { opened: 0, closed: 0 } }))

vi.mock("./process.js", () => ({
  openProcess: async (model: TextModel) => {
    children.embedders.opened += 1
    return {
      model,
      embed: async (texts: string[]) => texts.map(() => Float32Array.from([1, 0, 0, 0])),
      close: async () => {
        children.embedders.closed += 1
      },
    }
  },
  openRerankerProcess: async (model: TextModel) => {
    children.rerankers.opened += 1
    return {
      model,
      score: async (_: string, passages: string[]) => passages.map(() => 1),
      close: async () => {
        children.rerankers.closed += 1
      },
    }
  },
}))

const tiny: TextModel = {
  id: "tiny",
  title: "a five-word model",
  languages: "test",
  licence: "none",
  dims: 4,
  maxTokens: 3,
  chunksPerSecond: 1,
  pooling: "mean",
  prefix: { query: "fish ", passage: "" },
  onnx: "onnx/model.onnx",
  files: [],
}
const fixtures = fileURLToPath(new URL("./fixtures", import.meta.url))

/** One MCP call's search: a lane opens the model, embeds the question and closes what it opened. */
const search = async (question: string) => {
  const embedder = await openEmbedder(tiny, fixtures, { threads: 1 })
  try {
    return await embedder.embed([question], "query")
  } finally {
    await embedder.close()
  }
}

afterEach(() => {
  vi.useRealTimers()
  children.embedders = { opened: 0, closed: 0 }
  children.rerankers = { opened: 0, closed: 0 }
})

describe("keepModelsWarm", () => {
  it("**opens a query's model once** for two calls, each with its own embedder, and keeps passages here", async () => {
    const warm = keepModelsWarm()
    try {
      await search("crane repair")
      await search("budget")
      expect(children.embedders).toEqual({ opened: 1, closed: 0 })

      const embedder = await openEmbedder(tiny, fixtures, { threads: 1 })
      const [cat] = await embedder.embed(["cat"], "passage")
      await embedder.close()
      expect(Array.from(cat ?? []).map((value) => value.toFixed(4))).toEqual(["1.0000", "0.0000", "0.0000", "0.0000"])
      expect(children.embedders.opened).toBe(1)
    } finally {
      await warm.close()
    }
    expect(children.embedders.closed).toBe(1)
    expect(warmModels()).toBeUndefined()
  })

  it("**closes the model's process after the idle time** and opens it again on the next call", async () => {
    vi.useFakeTimers()
    const warm = keepModelsWarm({ idleMs: 1_000 })
    try {
      await search("crane repair")
      await vi.advanceTimersByTimeAsync(900)
      await search("budget")
      await vi.advanceTimersByTimeAsync(900)
      expect(children.embedders).toEqual({ opened: 1, closed: 0 })

      await vi.advanceTimersByTimeAsync(200)
      expect(children.embedders).toEqual({ opened: 1, closed: 1 })
      await search("holiday")
      expect(children.embedders.opened).toBe(2)
    } finally {
      await warm.close()
    }
  })

  it("**holds the reranker the same way** when the service is handed no holder of its own", async () => {
    const state = mkdtempSync(join(tmpdir(), "warm-models-"))
    const env = { ...process.env, WIRECAT_STATE_DIR: state }
    const model = rerankModel("mmarco")
    // Present at their sizes, which is all `isTextModelInstalled` reads; sparse, so they take no room.
    for (const [file, path] of placedText(model, textModelsDirectory(env))) {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, "")
      truncateSync(path, file.bytes)
    }
    const deps = { env, messenger: { app: { command: "wcat" } } } as unknown as ServiceDeps
    const rerank = async () => {
      const lane = await rerankLane(deps)?.()
      if (!lane || "skipped" in lane) throw new Error("no reranker")
      await lane.score("crane", ["the crane failed"])
      await lane.done()
    }
    const warm = keepModelsWarm()
    try {
      await rerank()
      await rerank()
      expect(children.rerankers).toEqual({ opened: 1, closed: 0 })
    } finally {
      await warm.close()
    }
    expect(children.rerankers.closed).toBe(1)
  })
})
