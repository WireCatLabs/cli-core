import { describe, expect, it } from "vitest"
import { type GetLlama, openLlamaEmbedder } from "./llama.js"
import { textModel, vectorModelKey } from "./models.js"

const model = { ...textModel("embeddinggemma-gpu"), maxTokens: 8 } as ReturnType<typeof textModel> & { gguf: string }

/** A llama.cpp whose GPU build loads but cannot take the model, as on a GPU without the memory for it. */
const fakeLlama = (gpuWorks: boolean) => {
  const calls: { gpu: unknown; gpuLayers?: unknown; tokens?: number[] }[] = []
  const getLlama = (async ({ gpu }: { gpu: unknown }) => {
    const call: (typeof calls)[number] = { gpu }
    calls.push(call)
    return {
      loadModel: async ({ gpuLayers }: { gpuLayers: unknown }) => {
        call.gpuLayers = gpuLayers
        if (gpu !== false && !gpuWorks) throw new Error("out of device memory")
        return {
          tokenize: (text: string) => [...text].map((letter) => letter.charCodeAt(0)),
          createEmbeddingContext: async () => ({
            getEmbeddingFor: async (tokens: number[]) => {
              call.tokens = tokens
              return { vector: [3, 4, 0] }
            },
            dispose: async () => {},
          }),
          dispose: async () => {},
        }
      },
      dispose: async () => {},
    }
  }) as unknown as GetLlama
  return { calls, getLlama }
}

describe("the GGUF embedder", () => {
  it("**keeps its own vectors**: a key apart from the ONNX EmbeddingGemma's, so one store never mixes the two", () => {
    expect(vectorModelKey(textModel("embeddinggemma-gpu"))).toBe("local:embeddinggemma-gpu:768")
    expect(vectorModelKey(textModel("embeddinggemma"))).toBe("local:embeddinggemma:768")
  })

  it("runs on the GPU when it loads there, with the model's prefix, cut to its limit, as unit vectors", async () => {
    const { calls, getLlama } = fakeLlama(true)
    const embedder = await openLlamaEmbedder(model, "/models", { threads: 2 }, getLlama)
    const [vector] = await embedder.embed(["hello"], "query")
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ gpu: "auto", gpuLayers: "max" })
    expect(String.fromCharCode(...(calls[0]?.tokens ?? []))).toBe("task:")
    expect(Array.from(vector ?? [])).toEqual([0.6000000238418579, 0.800000011920929, 0])
  })

  it("**falls back to llama.cpp on the CPU** with the same file when the GPU fails, never to ONNX", async () => {
    const { calls, getLlama } = fakeLlama(false)
    const embedder = await openLlamaEmbedder(model, "/models", { threads: 2 }, getLlama)
    await embedder.embed(["hello"], "passage")
    expect(calls.map(({ gpu, gpuLayers }) => [gpu, gpuLayers])).toEqual([
      ["auto", "max"],
      [false, 0],
    ])
  })
})
