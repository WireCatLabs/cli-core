import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import type { Message } from "../domain/models.js"
import { openCache } from "./open.js"
import { type WriteSeen, watchWrites } from "./sqlite/transaction.js"
import { openStore } from "./store.js"
import { VECTORS_PER_WRITE } from "./vectors.js"

// Rows one write may change. Every path below works in pages far under it, and the store here is big enough that a
// write over all of an account crosses it: such a write held the lock 13 s on a 5.5 GB store.
const ROWS_PER_WRITE = 5_000
const MESSAGES = 6_000
// A provider's page, as a sync saves it: Telegram and the mail sync fetch 100 at a time.
const PAGE = 100

const account = { provider: "example", account: "invented-budget" }
const MODEL = "invented-model"

const messageOf = (n: number): Message => ({
  id: `m${n}`,
  chatId: "room",
  senderId: null,
  senderName: null,
  timestamp: new Date(Date.UTC(2026, 0, 1) + n * 60_000).toISOString(),
  editedAt: null,
  text: `Invented message ${n} about the quarterly plan`,
  outgoing: false,
  attachments: [],
  replyTo: null,
  forwardedFrom: null,
  reactions: null,
})

const opened: { close(): unknown }[] = []
afterEach(async () => {
  for (const handle of opened.splice(0)) await handle.close()
})

const pages = (count: number) => Array.from({ length: Math.ceil(count / PAGE) }, (_, page) => page * PAGE)

it("no write of a sync, an embed or a sweep over a large account changes more than a bounded number of rows", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "write-budget-")), "store.db")
  const store = await openStore({ path, now: () => 1000 })
  opened.push(store)
  await store.accounts.saveAccount(account, { name: "Invented" })
  const seen: WriteSeen[] = []
  const unwatch = watchWrites((write) => seen.push(write))
  try {
    for (const from of pages(MESSAGES))
      await store.messages.saveMessages(
        account,
        "room",
        Array.from({ length: PAGE }, (_, n) => messageOf(from + n)),
        { via: "fixture" },
      )
    for (let after = 0; ; ) {
      const page = await store.vectors.messagesToEmbed(account, { model: MODEL, after, limit: PAGE })
      const last = page.at(-1)
      if (!last) break
      await store.vectors.saveMessageVectors(
        account,
        MODEL,
        2,
        page.map(({ messagePk, text }) => ({
          messagePk,
          hash: `invented-hash-${messagePk}`,
          length: text.length,
          occurredAt: 1000,
          vector: new Float32Array([1, 0]),
        })),
      )
      after = last.messagePk
    }
    for (const from of pages(MESSAGES / 2))
      await store.messages.markDeleted(
        account,
        Array.from({ length: PAGE }, (_, n) => `m${from + n}`),
        { chatId: "room" },
      )
    // A version before a deletion took the message's chunk left the rest to the sweep.
    const database = await openCache(path)
    const mark = database.prepare("UPDATE messages SET deleted_at = 1 WHERE deleted_at IS NULL AND id <= ?")
    for (const from of pages(MESSAGES)) {
      mark.run(from + PAGE)
      // The store's next write settles what the marks queued, as each deletion's own write does.
      await store.sync.setSyncState(account, "page", String(from))
    }
    database.close()
    expect(await store.vectors.dropGoneMessages(account)).toBe(MESSAGES / 2)
  } finally {
    unwatch()
  }
  const largest = seen.reduce((top, write) => (write.rows > top.rows ? write : top))
  expect(largest.rows, largest.caller).toBeLessThanOrEqual(ROWS_PER_WRITE)
}, 60_000)

// Chunks of one account, and how many of their messages are gone. A sweep that reads all of them inside one write
// holds the lock for nearly all of its time; one that reads them without it holds it for a small share, whatever the
// machine's speed. On CI runners single writes of the new sweep still took a third to half of it, so this runs only
// with WRITE_BUDGET_TIME=1 (pnpm exec vitest run src/store/write-budget.test.ts), and the row budget above guards CI.
const CHUNKS = Number(process.env.WRITE_BUDGET_CHUNKS ?? 100_000)
const GONE = 500
const HELD_SHARE = 1 / 2
const HELD_MS = 1_000

it.runIf(process.env.WRITE_BUDGET_TIME === "1")(
  "no write of the sweep of gone messages holds the lock for most of the sweep when few of many are gone",
  async () => {
    const path = join(mkdtempSync(join(tmpdir(), "write-budget-")), "store.db")
    const store = await openStore({ path, now: () => 1000 })
    opened.push(store)
    await store.accounts.saveAccount(account, { name: "Invented" })
    await store.messages.saveMessages(account, "room", [messageOf(0)], { via: "fixture" })
    const [seed] = await store.vectors.messagesToEmbed(account, { model: MODEL, after: 0, limit: 1 })
    await store.vectors.saveMessageVectors(account, MODEL, 2, [
      {
        messagePk: Number(seed?.messagePk),
        hash: "seed-hash",
        length: 10,
        occurredAt: 1000,
        vector: new Float32Array(2),
      },
    ])
    const database = await openCache(path)
    opened.push(database)
    // Copies of the seed's message, chunk and vector straight through SQL: saving them one by one takes minutes.
    const columns = (table: string) =>
      database
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .map(({ name }) => String(name))
        .filter((name) => name !== "id")
    const copy = (table: string, replace: Record<string, string>, from: string) => {
      const names = columns(table)
      database.exec(
        `INSERT INTO ${table} (${names.join(", ")}) SELECT ${names.map((name) => replace[name] ?? `s.${name}`).join(", ")} FROM ${from}`,
      )
    }
    const numbers = `(WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value + 1 FROM n WHERE value < ${CHUNKS}) SELECT value FROM n) n`
    database.exec("BEGIN")
    copy(
      "messages",
      { external_id: "'c' || n.value", sent_at: "s.sent_at + n.value" },
      `messages s, ${numbers} WHERE s.external_id = 'm0'`,
    )
    database.exec("DELETE FROM message_stems_pending; DELETE FROM mention_pending; DELETE FROM involvement_pending")
    copy(
      "chunks",
      { chunkable_id: "m.id", content_hash: "'h' || m.id" },
      "chunks s, messages m WHERE s.chunkable_type = 'message' AND s.content_hash = 'seed-hash' AND m.external_id LIKE 'c%'",
    )
    copy(
      "embeddings",
      { content_hash: "'h' || m.id" },
      "embeddings s, messages m WHERE s.content_hash = 'seed-hash' AND m.external_id LIKE 'c%'",
    )
    database.exec(`UPDATE messages SET deleted_at = 1 WHERE external_id LIKE 'c%' AND id % ${CHUNKS / GONE} = 0`)
    database.exec("COMMIT")
    // Otherwise the sweep's first commit runs the automatic checkpoint of the fixture's whole WAL.
    database.exec("PRAGMA wal_checkpoint(TRUNCATE)")
    const gone = Number(database.prepare("SELECT count(*) AS n FROM messages WHERE deleted_at IS NOT NULL").get()?.n)
    const seen: WriteSeen[] = []
    const unwatch = watchWrites((write) => seen.push(write))
    const started = performance.now()
    try {
      expect(await store.vectors.dropGoneMessages(account)).toBe(gone)
    } finally {
      unwatch()
    }
    const sweepMs = performance.now() - started
    const longest = seen.reduce((top, write) => (write.heldMs > top.heldMs ? write : top))
    expect(longest.heldMs, longest.caller).toBeLessThanOrEqual(Math.min(HELD_MS, sweepMs * HELD_SHARE))
  },
  120_000,
)

const DELETES = 1_200

// Each removed row also changes rows through triggers, so the split shows as no write taking most of the rows.
const expectSplit = (seen: WriteSeen[]) => {
  const total = seen.reduce((sum, { rows }) => sum + rows, 0)
  expect(Math.max(...seen.map(({ rows }) => rows))).toBeLessThanOrEqual(total / 2)
}

it("a tracker sync that finds every item gone marks them over several writes", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "write-budget-")), "store.db")
  const store = await openStore({ path, now: () => 1000 })
  opened.push(store)
  const tracker = { provider: "fake-tracker", account: "invented-budget" }
  await store.tracker.save(
    tracker,
    "issue",
    Array.from({ length: DELETES }, (_, n) => ({
      externalId: `i${n}`,
      key: `I-${n}`,
      title: `Invented issue ${n}`,
      team: "team-1",
      labels: [],
      updatedAt: 1000,
    })),
    1000,
  )
  const seen: WriteSeen[] = []
  const unwatch = watchWrites((write) => seen.push(write))
  try {
    expect(await store.tracker.removeUnlisted(tracker, "issue", [], 2000, 2000)).toBe(DELETES)
  } finally {
    unwatch()
  }
  expectSplit(seen)
})

it("a CRM sync that finds every deal gone marks them over several writes", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "write-budget-")), "store.db")
  const store = await openStore({ path, now: () => 1000 })
  opened.push(store)
  const portal = { provider: "example-crm", account: "invented-budget" }
  await store.crm.savePipelines(portal, "deal", [
    { externalId: "p1", name: "Sales", stages: [{ externalId: "s1", name: "New", position: 10, outcome: "open" }] },
  ])
  await store.crm.saveItems(
    portal,
    "deal",
    Array.from({ length: DELETES }, (_, n) => ({
      externalId: `d${n}`,
      title: `Invented deal ${n}`,
      pipeline: "p1",
      stage: "s1",
      updatedAt: 1000,
    })),
  )
  const seen: WriteSeen[] = []
  const unwatch = watchWrites((write) => seen.push(write))
  try {
    expect(await store.crm.removeUnlisted(portal, "deal", [], 5000)).toBe(DELETES)
  } finally {
    unwatch()
  }
  expectSplit(seen)
})

it("an embed batch saves its message vectors and plain vectors over several writes", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "write-budget-")), "store.db")
  const store = await openStore({ path, now: () => 1000 })
  opened.push(store)
  await store.accounts.saveAccount(account, { name: "Invented" })
  await store.messages.saveMessages(
    account,
    "room",
    Array.from({ length: PAGE }, (_, n) => messageOf(n)),
    { via: "fixture" },
  )
  const page = await store.vectors.messagesToEmbed(account, { model: MODEL, after: 0, limit: PAGE })
  const seen: WriteSeen[] = []
  const unwatch = watchWrites((write) => seen.push(write))
  try {
    await store.vectors.saveMessageVectors(
      account,
      MODEL,
      2,
      page.map(({ messagePk, text }) => ({
        messagePk,
        hash: `invented-hash-${messagePk}`,
        length: text.length,
        occurredAt: 1000,
        vector: new Float32Array([1, 0]),
      })),
    )
    expect(seen.length).toBe(Math.ceil(PAGE / VECTORS_PER_WRITE))
    expectSplit(seen)
    seen.length = 0
    await store.vectors.saveVectors(
      MODEL,
      2,
      Array.from({ length: PAGE }, (_, n) => ({ hash: `invented-chunk-${n}`, vector: new Float32Array([0, 1]) })),
    )
    expect(seen.length).toBe(Math.ceil(PAGE / VECTORS_PER_WRITE))
  } finally {
    unwatch()
  }
  const after = await store.vectors.messagesToEmbed(account, { model: MODEL, after: 0, limit: PAGE })
  expect(after.filter(({ embedded }) => !embedded)).toEqual([])
})
