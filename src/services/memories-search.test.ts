import { mkdirSync, mkdtempSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { Embedder } from "../embeddings/embed.js"
import { type TextModel, vectorModelKey } from "../embeddings/models.js"
import { type AccountKey, type MessageStore, openStore } from "../store/store.js"
import { searchMemoriesQuery } from "./memories-search.js"
import { searchAll } from "./search-all.js"

const tiny: TextModel = {
  id: "e5-small",
  title: "the tiny fixture under the previous default's name",
  languages: "test",
  licence: "none",
  dims: 4,
  maxTokens: 64,
  chunksPerSecond: 1,
  pooling: "mean",
  prefix: { query: "", passage: "" },
  onnx: "onnx/model.onnx",
  files: [{ name: "onnx/model.onnx", url: "", sha256: "", bytes: 318 }],
}

vi.mock("../embeddings/models.js", async (original) => {
  const real = await original<typeof import("../embeddings/models.js")>()
  return { ...real, textModel: (id: string) => (id === "e5-small" ? tiny : real.textModel(id)), meaningFloor: () => 0 }
})
vi.mock("../embeddings/embed.js", async (original) => {
  const real = await original<typeof import("../embeddings/embed.js")>()
  return { ...real, runEmbedders: () => ({ get: async () => embedder, close: async () => {} }) }
})

const NEAR = Float32Array.from([1, 0, 0, 0])
const FAR = Float32Array.from([-1, 0, 0, 0])
// Every query reads as NEAR; the roaster's memory is stored NEAR, every other one FAR.
const embedder: Embedder = { model: tiny, embed: async (texts) => texts.map(() => NEAR), close: async () => {} }
const embedders = { get: async () => embedder }

const ME: AccountKey = { provider: "telegram", account: "100" }
const stores: MessageStore[] = []
let env: NodeJS.ProcessEnv = {}

beforeEach(() => {
  const state = mkdtempSync(join(tmpdir(), "models-"))
  env = { WIRECAT_STATE_DIR: state }
  mkdirSync(join(state, "models", "text"), { recursive: true })
  symlinkSync(
    fileURLToPath(new URL("../embeddings/fixtures/tiny", import.meta.url)),
    join(state, "models", "text", "e5-small"),
  )
})
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
})

const seeded = async (bodies: string[]) => {
  const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "memories-search-")), "wirecat.db") })
  stores.push(store)
  const note = await store.notes.addNote({ text: "evidence" })
  const refs: string[] = []
  for (const body of bodies)
    refs.push(
      (
        await store.memories.add({
          kind: "preference",
          body,
          scope: "personal",
          evidence: [note.ref],
          author: { bot: "digest-writer", model: "synthetic-model-1" },
        })
      ).ref,
    )
  return { store, refs }
}

const embed = async (store: MessageStore, near: (text: string) => boolean) => {
  const key = vectorModelKey(tiny)
  const chunks = await store.memories.chunksToEmbed(key, { limit: 100 })
  await store.vectors.saveVectors(
    key,
    4,
    chunks.map(({ hash, text }) => ({ hash, vector: near(text) ? NEAR : FAR })),
  )
}

it("finds a memory by some words of a question, the one holding more of them first", async () => {
  const { store, refs } = await seeded([
    "Coffee with Ana on Fridays",
    "Buys coffee beans at Kestrel Roasters",
    "The garden needs water on Mondays",
  ])
  const found = await searchMemoriesQuery(store, "Where do I buy my coffee beans these days?", { env })
  expect(found.items.map(({ memory }) => memory.ref)).toEqual([refs[1], refs[0]])
  expect(found).toMatchObject({ by: "words", meaningSkipped: expect.stringContaining("vectors") })
})

it("keeps plain words strict, as every source does", async () => {
  const { store, refs } = await seeded(["Coffee with Ana on Fridays", "Buys coffee beans at Kestrel Roasters"])
  const found = await searchMemoriesQuery(store, "coffee beans", { env })
  expect(found.items.map(({ memory }) => memory.ref)).toEqual([refs[1]])
})

it("finds a memory by meaning when none of its words are typed, and only by words under quick", async () => {
  const { store, refs } = await seeded(["Buys coffee beans at Kestrel Roasters", "The garden needs water on Mondays"])
  await embed(store, (text) => text.includes("Kestrel"))
  const found = await searchMemoriesQuery(store, "espresso supplier", { env, embedders })
  expect(found.items).toEqual([expect.objectContaining({ foundBy: ["meaning"], meaningScore: 1 })])
  expect(found.items[0]?.memory.ref).toBe(refs[0])
  expect(found.by).toBe("words and meaning")
  const quick = await searchMemoriesQuery(store, "espresso supplier", { env, embedders, quick: true })
  expect(quick).toMatchObject({ items: [], by: "words" })
})

it("narrows both halves by scope:", async () => {
  const { store } = await seeded(["Buys coffee beans at Kestrel Roasters"])
  await embed(store, () => true)
  const found = await searchMemoriesQuery(store, "espresso supplier scope:work", { env, embedders })
  expect(found.items).toEqual([])
})

it("search all finds memories by meaning beside their words", async () => {
  const { store, refs } = await seeded(["Buys coffee beans at Kestrel Roasters", "The garden needs water on Mondays"])
  await embed(store, (text) => text.includes("Kestrel"))
  const found = await searchAll(store, ME, { text: "espresso supplier", limit: 20, only: ["memories"], env })
  expect(found.items).toEqual([expect.objectContaining({ kind: "memory", ref: refs[0], foundBy: ["meaning"] })])
})

it("refuses a field memories list filters by, rather than searching it as words", async () => {
  const { store } = await seeded(["Buys coffee beans at Kestrel Roasters"])
  await expect(searchMemoriesQuery(store, "coffee kind:preference", { env })).rejects.toThrow("not a memory field")
})
