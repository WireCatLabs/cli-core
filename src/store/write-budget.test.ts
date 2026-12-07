import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import type { Message } from "../domain/models.js"
import { type WriteSeen, watchWrites } from "./sqlite/transaction.js"
import { openStore } from "./store.js"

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
    for (const from of pages(MESSAGES))
      await store.messages.markDeleted(
        account,
        Array.from({ length: PAGE }, (_, n) => `m${from + n}`),
        { chatId: "room" },
      )
    expect(await store.vectors.dropGoneMessages(account)).toBe(MESSAGES)
  } finally {
    unwatch()
  }
  const largest = seen.reduce((top, write) => (write.rows > top.rows ? write : top))
  expect(largest.rows, largest.caller).toBeLessThanOrEqual(ROWS_PER_WRITE)
}, 60_000)
