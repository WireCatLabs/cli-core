import { createHash, randomUUID } from "node:crypto"
import { accessSync, constants, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import v8 from "node:v8"
import type { Tokenizer } from "@huggingface/tokenizers"

/** Changes when what the cache holds changes, so an older file is never read as a newer one. */
const FORMAT = 1
const CACHE = "tokenizer.cache.v8"
/** Encoded once when the cache is written and again on every read: a tokenizer that differs is rebuilt instead. */
const PROBE = "query: Что сказал Марко про счёт? 💸 naïve café — 12,5 € budget review with the harbour team 2026-12-05"

/**
 * A key → number table searched in a sorted array: loading it builds nothing, where the library's Map of a 262k-token
 * vocabulary and 515k merges takes about a second to build on every CLI call. The library reads both tables only
 * through `get` and `has`.
 */
class SortedTable {
  constructor(
    private readonly keys: string[],
    private readonly values: Int32Array,
  ) {}

  static entries(table: Map<string, number>) {
    const sorted = [...table].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return { keys: sorted.map(([key]) => key), values: Int32Array.from(sorted, ([, value]) => value) }
  }

  get size() {
    return this.keys.length
  }

  private find(key: string): number {
    let low = 0
    let high = this.keys.length - 1
    while (low <= high) {
      const middle = (low + high) >>> 1
      const probe = this.keys[middle] as string
      if (probe === key) return middle
      if (probe < key) low = middle + 1
      else high = middle - 1
    }
    return -1
  }

  get(key: string): number | undefined {
    const at = this.find(key)
    return at < 0 ? undefined : this.values[at]
  }

  has(key: string): boolean {
    return this.find(key) >= 0
  }

  *[Symbol.iterator](): IterableIterator<[string, number]> {
    for (let at = 0; at < this.keys.length; at++) yield [this.keys[at] as string, this.values[at] as number]
  }
}

interface BpeModel {
  tokens_to_ids: Map<string, number> | SortedTable
  bpe_ranks: Map<string, number> | SortedTable
  vocab: string[]
  unk_token?: string
  unk_token_id?: number
}

interface Cached {
  format: number
  source: string
  slim: object
  config: object
  tokens: { keys: string[]; values: Int32Array }
  ranks: { keys: string[]; values: Int32Array }
  vocab: string[]
  probe: number[]
}

const bpeOf = (tokenizer: Tokenizer): BpeModel | undefined => {
  const model = (tokenizer as unknown as { model?: Partial<BpeModel> }).model
  return model?.tokens_to_ids instanceof Map && model.bpe_ranks instanceof Map && Array.isArray(model.vocab)
    ? (model as BpeModel)
    : undefined
}

const same = (a: readonly number[], b: readonly number[]) => a.length === b.length && a.every((id, i) => id === b[i])

const writable = (folder: string) => {
  try {
    accessSync(folder, constants.W_OK)
    return true
  } catch {
    return false
  }
}

/**
 * The tokenizer library's version, not its folder: a sandbox, a moved data folder or a host step sees the same install
 * under another path, and a path in the key made each of them rebuild and rewrite the cache.
 */
const engineVersion = (engine: string) => {
  try {
    const manifest = join(engine, "node_modules", "@huggingface", "tokenizers", "package.json")
    return String(JSON.parse(readFileSync(manifest, "utf8")).version)
  } catch {
    return engine
  }
}

/**
 * The model's tokenizer, from a cache beside its files when one matches. embeddinggemma's tokenizer.json is 20 MB:
 * parsing and building it took about 1.7 s, and the cache loads it in about 0.15 s, which cut a `search all` on the
 * benchmark store from about 4.3 s to 3.45 s. Only BPE tokenizers are cached; the rest are small and built as before.
 */
export const loadTokenizer = (
  Built: typeof Tokenizer,
  folder: string,
  engine: string,
  read: (name: string) => string = (name) => readFileSync(join(folder, name), "utf8"),
): Tokenizer => {
  const files = ["tokenizer.json", "tokenizer_config.json"].map((name) => {
    const { size, mtimeMs } = statSync(join(folder, name))
    return `${name}:${size}:${mtimeMs}`
  })
  const source = createHash("sha256")
    .update([FORMAT, process.versions.v8, engineVersion(engine), ...files].join("\n"))
    .digest("hex")
  const path = join(folder, CACHE)
  try {
    const cached = v8.deserialize(readFileSync(path)) as Cached
    if (cached.format === FORMAT && cached.source === source) {
      const tokenizer = new Built(cached.slim, cached.config)
      const model = bpeOf(tokenizer)
      if (model) {
        model.tokens_to_ids = new SortedTable(cached.tokens.keys, cached.tokens.values)
        model.bpe_ranks = new SortedTable(cached.ranks.keys, cached.ranks.values)
        model.vocab = cached.vocab
        if (model.unk_token !== undefined) model.unk_token_id = model.tokens_to_ids.get(model.unk_token)
        if (same(tokenizer.encode(PROBE).ids, cached.probe)) return tokenizer
      }
    }
  } catch {
    // No cache yet, or one this build cannot read: the tokenizer is built from its files below.
  }
  const json = JSON.parse(read("tokenizer.json"))
  const config = JSON.parse(read("tokenizer_config.json"))
  const tokenizer = new Built(json, config)
  const model = bpeOf(tokenizer)
  // Building the cache costs about half a second; a folder it cannot be saved in would pay it on every call.
  if (!model || !writable(folder)) return tokenizer
  const cached: Cached = {
    format: FORMAT,
    source,
    slim: { ...json, model: { ...json.model, vocab: {}, merges: [] } },
    config,
    tokens: SortedTable.entries(model.tokens_to_ids as Map<string, number>),
    ranks: SortedTable.entries(model.bpe_ranks as Map<string, number>),
    vocab: model.vocab,
    probe: tokenizer.encode(PROBE).ids,
  }
  // Not the pid alone: sandboxes with their own pid namespace share one model folder and the same small pids.
  const partial = `${path}.${process.pid}.${randomUUID()}`
  try {
    writeFileSync(partial, v8.serialize(cached), { mode: 0o600 })
    renameSync(partial, path)
  } catch {
    // A model folder this user cannot write to still loads; only the next call is not faster.
    try {
      rmSync(partial, { force: true })
    } catch {}
  }
  return tokenizer
}
