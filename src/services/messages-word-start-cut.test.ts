import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import type { Message } from "../domain/models.js"
import { openCache } from "../store/open.js"
import { type AccountKey, type MessageStore, openStore } from "../store/store.js"
import { searchStore } from "./messages-archive-search.js"

const MINE: AccountKey = { provider: "telegram", account: "1" }
const OTHER: AccountKey = { provider: "telegram", account: "2" }

const live: MessageStore[] = []
afterEach(async () => {
  for (const store of live.splice(0)) await store.close()
})

const message = (id: number, chatId: string, second: number, text: string): Message => ({
  id: String(id),
  chatId,
  senderId: "200",
  senderName: "alice",
  timestamp: new Date(Date.UTC(2026, 0, 1, 10, 0, second)).toISOString(),
  editedAt: null,
  text,
  outgoing: false,
  attachments: [],
  replyTo: null,
  forwardedFrom: null,
  reactions: null,
})

/** Words that begin with "ana", so every message ties on the word index and the newest come first. */
const word = (n: number) => ["anagram", "anatomy", "analysis"][n % 3] as string
const group = (id: string) => ({
  id,
  title: `Group ${id}`,
  kind: "group" as const,
  unreadCount: 0,
  lastMessageAt: null,
  participantsCount: 5,
})

it("pages a word start as the whole candidate set orders it, past newer rows a page leaves out", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "word-start-cut-")), "messages.db")
  const store = await openStore({ path })
  live.push(store)
  await store.chats.saveChats(OTHER, [group("10")])
  await store.chats.saveChats(MINE, [group("10"), group("11")])
  // Another account's, newer than all of mine.
  await store.messages.saveMessages(
    OTHER,
    "10",
    Array.from({ length: 60 }, (_, n) => message(1000 + n, "10", 500 + n, word(n))),
    { via: "history" },
  )
  // Three to a second, so the cut ends inside a run of equal times; padded, so bm25 tells them apart.
  await store.messages.saveMessages(
    MINE,
    "10",
    Array.from({ length: 160 }, (_, n) => message(100 + n, "10", Math.floor(n / 3), `${word(n)}${" y".repeat(n % 5)}`)),
    { via: "history" },
  )
  // A hidden chat and deleted messages among my newest.
  await store.messages.saveMessages(
    MINE,
    "11",
    Array.from({ length: 30 }, (_, n) => message(400 + n, "11", 300 + n, word(n))),
    { via: "history" },
  )
  await store.searchIndex.upkeep()
  const database = await openCache(path)
  live.push(database as never)
  database.prepare("UPDATE chats SET searchable = 0 WHERE external_id = '11'").run()
  database.prepare("UPDATE messages SET deleted_at = 1 WHERE external_id IN ('259', '258', '250')").run()

  const all = await searchStore(store, MINE, { text: "ana", kind: "messages", limit: 1000 })
  expect(all.items).toHaveLength(157)
  for (const limit of [1, 5, 20, 21, 47, 100]) {
    const page = await searchStore(store, MINE, { text: "ana", kind: "messages", limit })
    expect(page.items.map(({ locator }) => locator)).toEqual(all.items.slice(0, limit).map(({ locator }) => locator))
    expect(page.items.map(({ score }) => score)).toEqual(all.items.slice(0, limit).map(({ score }) => score))
    expect(page.hasMore).toBe(true)
  }
  // Most candidates are another account's, so a cut that skipped the scope would come up short.
  const theirs = await searchStore(store, OTHER, { text: "ana", kind: "messages", limit: 1000 })
  expect(theirs.items).toHaveLength(60)
  const first = await searchStore(store, OTHER, { text: "ana", kind: "messages", limit: 7 })
  expect(first.items.map(({ locator }) => locator)).toEqual(theirs.items.slice(0, 7).map(({ locator }) => locator))
  expect(first.total).toEqual(theirs.total)
  // Without the count the same page comes back, its total only what it shows and that more follow.
  const uncounted = await searchStore(store, OTHER, { text: "ana", kind: "messages", limit: 7, countTotal: false })
  expect(uncounted.items).toEqual(first.items)
  expect(uncounted.total).toEqual({ value: 8, relation: "gte" })
})

it("pages a word start of the owner's own messages as the whole set orders it, the few among many", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "word-start-mine-")), "messages.db")
  const store = await openStore({ path })
  live.push(store)
  await store.chats.saveChats(MINE, [group("10")])
  // One in nine is the owner's, so the kept rows never fill a page from the first cut.
  await store.messages.saveMessages(
    MINE,
    "10",
    Array.from({ length: 270 }, (_, n) => ({
      ...message(100 + n, "10", Math.floor(n / 3), `${word(n)}${" y".repeat(n % 5)}`),
      outgoing: n % 9 === 0,
    })),
    { via: "history" },
  )
  await store.searchIndex.upkeep()

  const all = await searchStore(store, MINE, { text: "ana from:me", kind: "messages", limit: 1000 })
  expect(all.items).toHaveLength(30)
  for (const limit of [1, 4, 7, 29, 30]) {
    const page = await searchStore(store, MINE, { text: "ana from:me", kind: "messages", limit })
    expect(page.items.map(({ locator }) => locator)).toEqual(all.items.slice(0, limit).map(({ locator }) => locator))
  }
})
