import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { documentPicturesOver } from "./sqlite/document-pictures.js"
import { eventSearchOver } from "./sqlite/event-search.js"
import { memoriesStoreOver } from "./sqlite/memories.js"
import { scoreMessages } from "./sqlite/message-chunks.js"
import { noteSearchOver } from "./sqlite/note-search.js"
import type { StoreContext } from "./sqlite/open.js"
import { openStoreContext } from "./sqlite/open-store.js"
import { nearestRecords } from "./sqlite/record-chunks.js"
import { MAX_K } from "./sqlite/vector-index.js"
import { indexPays } from "./sqlite/vector-search.js"
import { saveVectors } from "./sqlite/vectors.js"

/** How many searches the index answered, so a test knows the index, not the scan, gave the first answer. */
const answered = vi.hoisted(() => ({ count: 0, missed: 0 }))
vi.mock("./sqlite/vector-index.js", async (original) => {
  const actual = await original<typeof import("./sqlite/vector-index.js")>()
  return {
    ...actual,
    searchIndex: (...args: Parameters<typeof actual.searchIndex>) => {
      const found = actual.searchIndex(...args)
      if (found !== undefined) answered.count++
      else answered.missed++
      return found
    },
  }
})

const opened: StoreContext[] = []
afterEach(() => {
  for (const context of opened.splice(0)) context.database.close()
})

const DIMS = 384
const MODEL = "local:invented:384"

const random = (seed: number) => () => {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
  return seed / 2_147_483_648 - 0.5
}

/** Unit vectors around a few centres, as texts on a few topics are. */
const topics = (seed: number) => {
  const next = random(seed)
  const unit = (vector: Float32Array) => {
    let sum = 0
    for (const value of vector) sum += value * value
    return vector.map((value) => value / Math.sqrt(sum))
  }
  const centres = Array.from({ length: 8 }, () => unit(Float32Array.from({ length: DIMS }, next)))
  return () => {
    const centre = centres[Math.floor((next() + 0.5) * centres.length)] as Float32Array
    return unit(centre.map((value) => value + next() * 0.15))
  }
}

const open = async () => {
  const path = join(mkdtempSync(join(tmpdir(), "int8-all-kinds-")), "wirecat.db")
  const context = await openStoreContext({ path, now: () => 1000 })
  opened.push(context)
  return context
}

/**
 * `count` owners made by `owner`, each with one chunk of `type` and a vector of its own; the owners' ids. Every
 * account partition holds some, as a store with two accounts does.
 */
const owned = (
  context: StoreContext,
  type: string,
  count: number,
  vector: () => Float32Array,
  owner: (n: number, account: number) => number,
  { position = 0, accounts = [] as (number | null)[] } = {},
) => {
  const { database } = context
  const ids: number[] = []
  const vectors: { hash: string; vector: Float32Array }[] = []
  database.exec("BEGIN")
  const chunk = database.prepare(
    `INSERT INTO chunks (chunkable_type, chunkable_id, position, start_offset, end_offset, content_hash, account_id,
      occurred_at, created_at, updated_at) VALUES (?, ?, ?, 0, 1, ?, ?, ?, 1, 1)`,
  )
  for (let n = 0; n < count; n++) {
    const account = accounts.length ? (accounts[n % accounts.length] ?? null) : null
    const id = owner(n, account ?? 0)
    chunk.run(type, id, position, `${type}-${n}`, account, n)
    ids.push(id)
    vectors.push({ hash: `${type}-${n}`, vector: vector() })
  }
  saveVectors(context, MODEL, DIMS, vectors)
  database.exec("COMMIT")
  return ids
}

const insert = (context: StoreContext, sql: string, ...values: (string | number | null)[]) =>
  Number(context.database.prepare(`${sql} RETURNING id`).get(...values)?.id)

const accountsOf = (context: StoreContext) =>
  ["a", "b"].map((name) =>
    insert(
      context,
      "INSERT INTO accounts (provider, external_id, created_at, updated_at) VALUES ('example', ?, 1, 1)",
      name,
    ),
  )

/** The index's answer, then the scan's: an int8 index still being filled is not searched. */
const bothWays = async <T>(context: StoreContext, search: () => Promise<T>) => {
  const before = { ...answered }
  const started = performance.now()
  const indexed = await search()
  const indexedMs = performance.now() - started
  expect(answered.count).toBeGreaterThan(before.count)
  expect(answered.missed).toBe(before.missed)
  const scannedBefore = answered.count
  context.database.prepare("UPDATE vector_indexes SET building = ''").run()
  const again = performance.now()
  const scanned = await search()
  const scannedMs = performance.now() - again
  expect(answered.count).toBe(scannedBefore)
  context.database.prepare("UPDATE vector_indexes SET building = NULL").run()
  return { indexed, scanned, indexedMs, scannedMs }
}

/** Recall@`limit` of the index against the scan over `queries` queries, and the time each took in all. */
const measure = async <T>(
  context: StoreContext,
  vector: () => Float32Array,
  limit: number,
  search: (query: Float32Array) => Promise<T[]>,
  key: (hit: T) => string,
) => {
  const queries = 10
  let kept = 0
  let found = 0
  let indexedMs = 0
  let scannedMs = 0
  for (let n = 0; n < queries; n++) {
    const query = vector()
    const both = await bothWays(context, () => search(query))
    // `scoreNotes` scores every ref when it scans, so the exact answer is the scan's first `limit`.
    const exact = new Set(both.scanned.slice(0, limit).map(key))
    expect(both.indexed.length).toBe(exact.size)
    kept += both.indexed.filter((hit) => exact.has(key(hit))).length
    found += exact.size
    indexedMs += both.indexedMs
    scannedMs += both.scannedMs
  }
  return { recall: kept / found, indexedMs, scannedMs }
}

const report = (kind: string, result: { recall: number; indexedMs: number; scannedMs: number }) => {
  if (process.env.WIRECAT_INT8_TIMING)
    process.stderr.write(
      `${kind}: recall@10 ${result.recall.toFixed(3)}, int8 ${result.indexedMs.toFixed(0)} ms, ` +
        `scan ${result.scannedMs.toFixed(0)} ms for 10 queries\n`,
    )
  expect(result.recall).toBeGreaterThanOrEqual(0.99)
  // Loose on purpose: shared runners vary too much for a close bound. It catches an index path that reads far more
  // than the scan, as the records' did while each candidate batch listed every live record.
  expect(result.indexedMs).toBeLessThan(result.scannedMs * 3 + 500)
}

const COUNT = 3_000

describe("int8 search with a full-vector rescore, beside the scan, for every kind besides messages", () => {
  it("memories", async () => {
    const context = await open()
    const vector = topics(11)
    owned(context, "memory", COUNT, vector, (n) =>
      insert(
        context,
        `INSERT INTO memories (kind, body, author_type, author_id, status, scope, created_at, updated_at)
          VALUES ('fact', ?, 'person', 1, 'active', 'personal', 1, 1)`,
        `m${n}`,
      ),
    )
    const memories = memoriesStoreOver(context)
    report(
      "memories",
      await measure(
        context,
        vector,
        10,
        (query) => memories.nearest(MODEL, query, { limit: 10 }),
        ({ memory }) => memory.ref,
      ),
    )
  })

  it("calendar events, in every account's partition", async () => {
    const context = await open()
    const vector = topics(12)
    const accounts = accountsOf(context)
    owned(
      context,
      "event",
      COUNT,
      vector,
      (n) =>
        insert(
          context,
          "INSERT INTO events (origin, title, created_at, updated_at) VALUES ('example', ?, 1, 1)",
          `e${n}`,
        ),
      { accounts },
    )
    const events = eventSearchOver(context)
    report(
      "events",
      await measure(
        context,
        vector,
        10,
        (query) => events.nearest(MODEL, query, { limit: 10 }),
        ({ ref }) => ref,
      ),
    )
  })

  it("records (people)", async () => {
    const context = await open()
    const vector = topics(13)
    owned(context, "person", COUNT, vector, (n) =>
      insert(context, "INSERT INTO persons (name, created_at, updated_at) VALUES (?, 1, 1)", `Person ${n}`),
    )
    report(
      "records",
      await measure(
        context,
        vector,
        10,
        (query) => nearestRecords(context, MODEL, query, { kinds: ["person"], limit: 10 }),
        ({ id }) => String(id),
      ),
    )
  })

  it("document pictures, narrowed to an account", async () => {
    const context = await open()
    const vector = topics(14)
    const accounts = accountsOf(context)
    owned(
      context,
      "document_picture",
      COUNT,
      vector,
      (n, account) =>
        insert(
          context,
          `INSERT INTO documents (account_id, external_id, kind, created_at, updated_at)
            VALUES (?, ?, 'file', 1, 1)`,
          account,
          `d${n}`,
        ),
      { accounts },
    )
    const pictures = documentPicturesOver(context)
    report(
      "pictures",
      await measure(
        context,
        vector,
        10,
        (query) => pictures.nearestPictures(MODEL, query, { limit: 10, folderIds: [String(accounts[0])] }),
        ({ ref }) => ref,
      ),
    )
  })

  it("notes among a filter's own, more than the scan reads whole", async () => {
    const context = await open()
    const vector = topics(15)
    const ids = owned(context, "note", MAX_K + 1_000, vector, (n) =>
      insert(
        context,
        "INSERT INTO notes (notable_type, notable_id, body, created_at, updated_at) VALUES ('person', 1, ?, 1, 1)",
        `n${n}`,
      ),
    )
    const refs = ids.slice(0, MAX_K + 500).map((id) => `note:${id}`)
    const notes = noteSearchOver(context)
    report(
      "notes",
      await measure(
        context,
        vector,
        10,
        (query) => notes.scoreNotes(MODEL, query, refs, 10),
        ({ ref }) => ref,
      ),
    )
  })

  it("messages among a filter's own, more than the scan reads whole", async () => {
    const context = await open()
    const vector = topics(16)
    const [account] = accountsOf(context)
    const chat = insert(
      context,
      `INSERT INTO chats (account_id, external_id, kind, searchable, created_at, updated_at)
        VALUES (?, 'c', 'group', 1, 1, 1)`,
      account as number,
    )
    const pks = owned(
      context,
      "message",
      MAX_K + 1_000,
      vector,
      (n) =>
        insert(
          context,
          `INSERT INTO messages (chat_id, account_id, external_id, sent_at, text, source, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'x', 'fixture', 1, 1)`,
          chat,
          account as number,
          `m${n}`,
          n,
        ),
      { accounts: [account as number] },
    )
    const within = pks.slice(0, MAX_K + 500)
    report(
      "messages among pks",
      await measure(
        context,
        vector,
        10,
        (query) => scoreMessages(context, account as number, { model: MODEL, query, pks: within, limit: 10 }),
        ({ messageId }) => messageId,
      ),
    )
  })

  it("the owner's own messages, too few of the account's for candidates checked after the index", async () => {
    const context = await open()
    const vector = topics(17)
    const [account] = accountsOf(context)
    const chat = insert(
      context,
      `INSERT INTO chats (account_id, external_id, kind, searchable, created_at, updated_at)
        VALUES (?, 'c', 'group', 1, 1, 1)`,
      account as number,
    )
    const total = 100_000
    const message = context.database.prepare(
      `INSERT INTO messages (chat_id, account_id, external_id, sent_at, text, outgoing, source, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'x', ?, 'fixture', 1, 1) RETURNING id`,
    )
    const own: number[] = []
    owned(
      context,
      "message",
      total,
      vector,
      (n) => {
        const id = Number(message.get(chat, account as number, `m${n}`, n, n % 22 === 0 ? 1 : 0)?.id)
        if (n % 22 === 0) own.push(id)
        return id
      },
      { accounts: [account as number] },
    )
    // `search all`'s own lane asks for `MEANING_DEPTH`; at this share the index's widest answer held too few of them.
    const depth = 100
    expect(own.length).toBeGreaterThan(MAX_K)
    expect(indexPays(own.length, total, depth)).toBe(false)
    report(
      "own messages (4,546 of 100,000)",
      await measure(
        context,
        vector,
        10,
        async (query) =>
          (await scoreMessages(context, account as number, { model: MODEL, query, pks: own, limit: depth })).slice(
            0,
            10,
          ),
        ({ messageId }) => messageId,
      ),
    )
  }, 120_000)
})
