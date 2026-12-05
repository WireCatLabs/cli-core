import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Tokenizer } from "@huggingface/tokenizers"
import { expect, it, vi } from "vitest"
import { loadTokenizer } from "./tokenizer-cache.js"

const LETTERS = "abcdefghijklmnopqrstuvwxyzабвгдеёжзийклмнопрстуфхцчшщъыьэюя"
const MERGES = [
  ["h", "a"],
  ["ha", "r"],
  ["b", "o"],
  ["u", "r"],
  ["bo", "ur"],
  ["с", "ч"],
]

const bpeFolder = () => {
  const folder = mkdtempSync(join(tmpdir(), "tokenizer-cache-"))
  const vocab: Record<string, number> = { "<unk>": 0, "<s>": 1 }
  for (const token of [...LETTERS, ...MERGES.map((pair) => pair.join("")), "harbour", "счёт"])
    vocab[token] ??= Object.keys(vocab).length
  writeFileSync(
    join(folder, "tokenizer.json"),
    JSON.stringify({
      version: "1.0",
      added_tokens: [
        { id: 1, content: "<s>", single_word: false, lstrip: false, rstrip: false, normalized: false, special: true },
      ],
      normalizer: null,
      pre_tokenizer: { type: "Whitespace" },
      post_processor: null,
      decoder: null,
      model: { type: "BPE", vocab, merges: MERGES.map((pair) => pair.join(" ")), unk_token: "<unk>" },
    }),
  )
  writeFileSync(join(folder, "tokenizer_config.json"), JSON.stringify({}))
  return folder
}

const TEXTS = ["harbour bour", "счёт за причал", "zebra <s> ?"]
const ids = (tokenizer: Tokenizer) => TEXTS.map((text) => tokenizer.encode(text).ids)

it("loads a BPE tokenizer from its cache with the same ids, and rebuilds it when its files change", () => {
  const folder = bpeFolder()
  const read = vi.fn((name: string) => readFileSync(join(folder, name), "utf8"))
  const built = new Tokenizer(JSON.parse(read("tokenizer.json")), {})
  read.mockClear()

  const first = loadTokenizer(Tokenizer, folder, "engine-a", read)
  expect(ids(first)).toEqual(ids(built))
  expect(read).toHaveBeenCalledTimes(2)
  expect(existsSync(join(folder, "tokenizer.cache.v8"))).toBe(true)

  const cached = loadTokenizer(Tokenizer, folder, "engine-a", read)
  expect(read).toHaveBeenCalledTimes(2)
  expect(ids(cached)).toEqual(ids(built))

  loadTokenizer(Tokenizer, folder, "engine-b", read)
  expect(read).toHaveBeenCalledTimes(4)

  writeFileSync(join(folder, "tokenizer.cache.v8"), "not a cache")
  expect(ids(loadTokenizer(Tokenizer, folder, "engine-b", read))).toEqual(ids(built))
  expect(read).toHaveBeenCalledTimes(6)
})
