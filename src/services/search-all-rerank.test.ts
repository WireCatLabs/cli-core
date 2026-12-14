import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { Chat, Message } from "../domain/models.js"
import { type AccountKey, type MessageStore, openStore } from "../store/store.js"
import type { MeaningLane, RerankLane } from "./messages-discovery.js"
import { rerankLane } from "./messages-rerank.js"
import { searchAll } from "./search-all.js"
import { carriedCosines, messagesReranking } from "./search-all-rerank.js"

const account: AccountKey = { provider: "synthetic", account: "500" }
const live: MessageStore[] = []
afterEach(async () => {
  for (const store of live.splice(0)) await store.close()
})

const chat: Chat = {
  id: "boats",
  title: "Boat club",
  kind: "group",
  unreadCount: 0,
  lastMessageAt: null,
  participantsCount: null,
}

const TEXTS = [
  "the boat deposit is paid",
  "boat keys are with the harbour office",
  "boat trip moved to the marina on sunday",
  "the boat needs new sails",
]

const message = (id: number, text: string): Message => ({
  id: String(id),
  chatId: "boats",
  senderId: "900",
  senderName: "Ana Lopez",
  timestamp: `2025-05-0${id + 1}T10:00:00.000Z`,
  editedAt: null,
  text,
  outgoing: false,
  attachments: [],
  replyTo: null,
  forwardedFrom: null,
  reactions: null,
})

const seeded = async () => {
  const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "search-all-rerank-")), "store.db") })
  live.push(store)
  await store.accounts.saveAccount(account, { name: "synthetic" })
  await store.chats.saveChats(account, [chat])
  await store.messages.saveMessages(
    account,
    "boats",
    TEXTS.map((text, n) => message(n + 1, text)),
    { via: "history" },
  )
  await store.searchIndex.fillSearchIndex({})
  return store
}

const noMeaning: MeaningLane = async () => ({ skipped: { reason: "no model in this test", model: "e5-small" } })

/** A reranker that reads only whether a passage holds `liked`; counts its opens and closes. */
const fakeReranker = (liked: string) => {
  const calls = { opened: 0, closed: 0, passages: [] as string[] }
  const lane: RerankLane = async () => {
    calls.opened++
    return {
      model: "fake-reranker",
      score: async (_question, passages) => {
        calls.passages.push(...passages)
        return passages.map((passage) => (passage.includes(liked) ? 10 : 0))
      },
      done: async () => {
        calls.closed++
      },
    }
  }
  return { lane, calls }
}

const env = () => ({ WIRECAT_STATE_DIR: mkdtempSync(join(tmpdir(), "search-all-rerank-state-")) })

const search = (
  store: MessageStore,
  { rerank, off, exact }: { rerank?: RerankLane | null; off?: true; exact?: true },
  environment = env(),
) =>
  searchAll(
    store,
    account,
    {
      text: "boat",
      limit: 10,
      only: ["messages"],
      later: false,
      own: false,
      ...(exact ? { exact } : {}),
      ...(off ? { rerank: false } : {}),
      env: environment,
    },
    {},
    undefined,
    noMeaning,
    undefined,
    rerank,
  )

describe("search all's reranker", () => {
  it("**reorders the first messages by default**: the hit the reranker prefers comes first", async () => {
    const store = await seeded()
    const plain = (await search(store, { rerank: null })).items.map(({ ref }) => ref)
    const last = plain.at(-1) as string
    const liked = TEXTS[Number(last.split("/").at(-1)) - 1] as string
    const { lane, calls } = fakeReranker(liked)

    const found = await search(store, { rerank: lane })

    expect(found.items[0]?.ref).toBe(last)
    expect(found.items.map(({ ref }) => ref).sort()).toEqual([...plain].sort())
    expect(found.messagesRerank).toEqual({ model: "fake-reranker", scored: plain.length })
    expect(calls.passages[0]).toMatch(/^\[Boat club · Ana Lopez · 2025-05-\d\d\] /)
    expect(calls).toMatchObject({ opened: 1, closed: 1 })
  })

  it("never opens the reranker with --no-rerank, with exact, or when the settings turned it off", async () => {
    const store = await seeded()
    const { lane, calls } = fakeReranker("marina")

    const off = await search(store, { rerank: lane, off: true })
    const exact = await search(store, { rerank: lane, exact: true })
    const settingOff = await search(store, { rerank: null })

    expect(calls.opened).toBe(0)
    expect(off.messagesRerank).toBeUndefined()
    expect(exact.messagesRerank).toBeUndefined()
    expect(settingOff.messagesRerank).toBeUndefined()
  })

  it("keeps the order and says why when the model is not downloaded: a search never downloads it", async () => {
    const store = await seeded()
    const environment = env()
    const plain = (await search(store, { rerank: null }, environment)).items.map(({ ref }) => ref)
    const lane = rerankLane({ env: environment, messenger: { app: { command: "tg" } } }) as RerankLane

    const found = await search(store, { rerank: lane }, environment)

    expect(found.items.map(({ ref }) => ref)).toEqual(plain)
    expect(found.messagesRerank).toEqual({
      skipped: { reason: "mmarco is not downloaded", step: "models.download", model: "mmarco" },
    })
  })

  it("gives a caller that passes no lane, as wcat does, the default model", async () => {
    const store = await seeded()

    const found = await search(store, {})

    expect(found.messagesRerank).toMatchObject({ skipped: { model: "mmarco" } })
  })

  it("reads no deeper than without it while the model is not on disk", async () => {
    const store = await seeded()
    const { lane } = fakeReranker("marina")
    const absent: RerankLane = Object.assign(async () => lane(), { ready: () => false })
    const present: RerankLane = Object.assign(async () => lane(), { ready: () => true })

    expect(messagesReranking({ text: "boat" }, store, { readsMeaning: true, rerank: absent })?.depth).toBe(0)
    expect(messagesReranking({ text: "boat" }, store, { readsMeaning: true, rerank: present })?.depth).toBe(50)
  })

  it("keeps the order and releases the model when scoring fails", async () => {
    const store = await seeded()
    const plain = (await search(store, { rerank: null })).items.map(({ ref }) => ref)
    let closed = 0
    const failing: RerankLane = async () => ({
      model: "fake-reranker",
      score: async () => {
        throw new Error("the model process ended")
      },
      done: async () => {
        closed++
      },
    })

    const found = await search(store, { rerank: failing })

    expect(found.items.map(({ ref }) => ref)).toEqual(plain)
    expect(found.messagesRerank).toEqual({
      skipped: { reason: "fake-reranker failed: the model process ended", model: "fake-reranker" },
    })
    expect(closed).toBe(1)
  })

  it("loads no model for a search that reads no messages", async () => {
    const store = await seeded()
    const { lane, calls } = fakeReranker("marina")

    await searchAll(
      store,
      account,
      { text: "boat", limit: 10, only: ["notes"], env: env() },
      {},
      undefined,
      noMeaning,
      undefined,
      lane,
    )

    expect(calls.opened).toBe(0)
  })

  it("releases a model it loaded ahead when nothing asked it to score", async () => {
    const store = await seeded()
    const { lane, calls } = fakeReranker("marina")

    const reranking = messagesReranking({ text: "boat" }, store, { readsMeaning: true, rerank: lane })
    await reranking?.close()

    expect(calls).toMatchObject({ opened: 1, closed: 1 })
  })

  it("hands the lane's cosines out again in the reranked order, so the merge keeps it", () => {
    const before = [{ ref: "a" }, { ref: "b" }, { ref: "c" }]
    const after = [{ ref: "c" }, { ref: "a" }, { ref: "b" }]
    // b was found by words only: the merge would give it a's cosine.
    const cosines = new Map([
      ["a", 0.9],
      ["c", 0.5],
    ])

    carriedCosines(before, after, cosines)

    expect(Object.fromEntries(cosines)).toEqual({ c: 0.9, a: 0.9, b: 0.5 })
  })
})
