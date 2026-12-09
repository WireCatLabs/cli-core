import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { chunkHash } from "../conversations/chunks.js"
import { type MessageStore, openStore } from "../store/store.js"
import { CHECK_EVERY_MS, type MessageVector, messagePassage, messagesWithoutVector } from "./message-vectors.js"

// Pinned from the code before the formatter was shared: a changed byte here re-embeds every stored message.
const PINNED = [
  {
    zone: "UTC",
    message: {
      text: "уйдёт в 9:40",
      chatTitle: "Поездка",
      senderName: "Anna",
      sentAt: Date.UTC(2026, 10, 20, 23, 59, 59),
    },
    passage: "Поездка · Anna · 2026-11-20\nуйдёт в 9:40",
    hash: "504518a3a1bf9a0b7ec3f6e00acf3d738633837365ac3bbffea64919c40fc9e8",
  },
  {
    zone: "Europe/Madrid",
    message: { text: "cat", chatTitle: " Team ", senderName: null, sentAt: Date.UTC(2026, 10, 20, 23, 0, 0) },
    passage: "Team · 2026-11-21\ncat",
    hash: "eb3f50e1bd6389629c0638bce5c8b3e813076701d7115fae2ff48dd21abc090d",
  },
  {
    zone: "Europe/Madrid",
    message: { text: "dst", chatTitle: null, senderName: "  ", sentAt: Date.UTC(2026, 2, 29, 0, 59, 59) },
    passage: "2026-03-29\ndst",
    hash: "a034fad225b96bef2fe1dc3f285904e7fdd4ac5ae36feab9795c5db92d148202",
  },
  {
    zone: "America/Los_Angeles",
    message: { text: "", chatTitle: "   ", senderName: "Bo", sentAt: Date.UTC(2026, 0, 1, 7, 59, 0) },
    passage: "Bo · 2025-12-31\n",
    hash: "7f9b7133ee620ea966315a9ecc023db087dfd58930b1d21debd7fe0357b6c08d",
  },
  {
    zone: "Asia/Kolkata",
    message: { text: "x\ny", chatTitle: "Chat", senderName: "Bo", sentAt: Date.UTC(2026, 5, 30, 18, 30, 0) },
    passage: "Chat · Bo · 2026-07-01\nx\ny",
    hash: "70ec4d2b86b809029ed8f4aaec13d836ee1206cf80e40bc471c5a516db0000f9",
  },
]

it("keeps every passage and hash byte for byte, so no stored message is embedded again", () => {
  for (const { zone, message, passage, hash } of [...PINNED, ...PINNED]) {
    expect(messagePassage(message, zone)).toBe(passage)
    expect(chunkHash(passage)).toBe(hash)
  }
})

describe("the scan for messages without a current vector", () => {
  const MODEL = "test-model"
  const account = { provider: "max", account: "1" }
  const stores: MessageStore[] = []
  afterEach(async () => {
    vi.restoreAllMocks()
    for (const store of stores.splice(0)) await store.close()
  })

  const message = (id: number, text: string, editedAt: string | null = null) => ({
    id: String(id),
    chatId: "1",
    senderId: "200",
    senderName: "alice",
    timestamp: new Date(Date.UTC(2026, 0, 1, 10, id)).toISOString(),
    editedAt,
    text,
    outgoing: false,
    attachments: [],
    replyTo: null,
    forwardedFrom: null,
    reactions: null,
  })
  const titled = (title: string) => [
    { id: "1", title, kind: "group" as const, unreadCount: 0, lastMessageAt: null, participantsCount: null },
  ]
  const seeded = async () => {
    const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "message-scan-")), "store.db") })
    stores.push(store)
    await store.chats.saveChats(account, titled("Harbour"))
    await store.messages.saveMessages(
      account,
      "1",
      [1, 2, 3].map((id) => message(id, `note ${id}`)),
      { via: "history" },
    )
    return store
  }
  const scan = (store: MessageStore, options: { budget?: number; now?: number } = {}) =>
    messagesWithoutVector(store, account, { model: MODEL, budget: options.budget ?? 100, now: options.now ?? NOW })
  const embed = async (store: MessageStore, found: { items: MessageVector[] }) =>
    store.vectors.saveMessageVectors(
      account,
      MODEL,
      2,
      found.items.map((one) => ({ ...one, vector: new Float32Array([1, 0]) })),
    )
  const texts = (found: { items: MessageVector[] }) => found.items.map(({ text }) => text.split("\n")[1])
  const NOW = Date.UTC(2026, 5, 1)

  it("reads only new and edited messages between full checks, and counts the rest past the budget", async () => {
    const store = await seeded()
    await embed(store, await scan(store))
    const read = vi.spyOn(store.vectors, "messagesToEmbed")
    expect(await scan(store, { now: NOW + 1 })).toEqual({ items: [], beyond: 0 })
    expect(read.mock.calls.map(([, { every }]) => every)).toEqual([false])
    expect((await read.mock.results[0]?.value) ?? []).toEqual([])

    await store.messages.saveMessages(
      account,
      "1",
      [message(2, "note 2, moved to Friday", new Date(NOW).toISOString()), message(4, "note 4")],
      { via: "live" },
    )
    expect(texts(await scan(store, { now: NOW + 2 }))).toEqual(["note 2, moved to Friday", "note 4"])
    expect(await scan(store, { now: NOW + 3, budget: 1 })).toMatchObject({ beyond: 1 })
  })

  it("finds the messages of a renamed chat at the next full check, and checks all again until none is left out", async () => {
    const store = await seeded()
    await embed(store, await scan(store))
    await store.chats.saveChats(account, titled("Harbour review"))
    expect(await scan(store, { now: NOW + 1 })).toEqual({ items: [], beyond: 0 })

    const later = NOW + CHECK_EVERY_MS
    const first = await scan(store, { now: later, budget: 2 })
    expect(first.items.map(({ text }) => text.split(" · ")[0])).toEqual(["Harbour review", "Harbour review"])
    expect(first.beyond).toBe(1)
    await embed(store, first)
    const second = await scan(store, { now: later + 1, budget: 2 })
    expect(texts(second)).toEqual(["note 3"])
    expect(texts(await scan(store, { now: later + 2, budget: 2 }))).toEqual(["note 3"])
    expect(await store.vectors.messagesCheckedAt(account, MODEL)).toBe(NOW)
    await embed(store, second)
    expect(await scan(store, { now: later + 3 })).toEqual({ items: [], beyond: 0 })
    expect(await store.vectors.messagesCheckedAt(account, MODEL)).toBe(later + 3)
    expect(await scan(store, { now: later + 4 })).toEqual({ items: [], beyond: 0 })
  })
})
