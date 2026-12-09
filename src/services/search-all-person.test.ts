import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { Chat, Message } from "../domain/models.js"
import { type AccountKey, type MessageStore, openStore } from "../store/store.js"
import { type SearchAllRequest, searchAll } from "./search-all.js"
import { peopleNamed } from "./search-all-person.js"

const account: AccountKey = { provider: "synthetic", account: "500" }
const live: MessageStore[] = []
afterEach(async () => {
  for (const store of live.splice(0)) await store.close()
})

const chat = (id: string, kind: Chat["kind"], title: string): Chat => ({
  id,
  title,
  kind,
  unreadCount: 0,
  lastMessageAt: null,
  participantsCount: null,
})

const message = (chatId: string, id: string, day: number, text: string): Message => ({
  id,
  chatId,
  senderId: "900",
  senderName: "Someone",
  timestamp: `2025-05-${String(day).padStart(2, "0")}T10:00:00.000Z`,
  editedAt: null,
  text,
  outgoing: false,
  attachments: [],
  replyTo: null,
  forwardedFrom: null,
  reactions: null,
})

/** Shen Xinyi's chat holds the cupping but never her name; a busy group says "coffee cupping at the shop" often. */
const seeded = async () => {
  const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "search-all-person-")), "store.db") })
  live.push(store)
  await store.accounts.saveAccount(account, { name: "synthetic" })
  await store.people.savePeople(account, [
    { id: "500", name: "Feng Haoran" },
    { id: "800", name: "Shen Xinyi" },
    { id: "801", name: "Sister Li" },
    { id: "802", name: "Shenzhen Yueju Boutique Hotel" },
    { id: "803", name: "Small appliance shop" },
    { id: "804", name: "Xinran" },
  ])
  await store.chats.saveChats(account, [
    chat("d800", "dialog", "Shen Xinyi"),
    chat("d801", "dialog", "Sister Li"),
    chat("d802", "dialog", "Shenzhen Yueju Boutique Hotel"),
    chat("d803", "dialog", "Small appliance shop"),
    chat("d804", "dialog", "Xinran"),
    chat("g1", "group", "Coffee lovers"),
  ])
  await store.roster.saveMembers(account, "d800", ["500", "800"])
  await store.roster.saveMembers(account, "d801", ["500", "801"])
  await store.roster.saveMembers(account, "d802", ["500", "802"])
  await store.roster.saveMembers(account, "d803", ["500", "803"])
  await store.roster.saveMembers(account, "d804", ["500", "804"])
  await store.roster.saveMembers(account, "g1", ["500", "800", "801"])
  await store.messages.saveMessages(
    account,
    "d800",
    [
      message("d800", "1", 8, "Haoran, the Baoshan cupping is on Saturday the 10th"),
      message("d800", "2", 9, "Sorry, the cupping moves to Sunday"),
    ],
    { via: "history" },
  )
  await store.messages.saveMessages(account, "d801", [message("d801", "1", 7, "The cupping was lovely")], {
    via: "history",
  })
  await store.messages.saveMessages(
    account,
    "g1",
    [1, 2, 3, 4, 5].map((n) => message("g1", String(n), n, `When is the coffee cupping at the shop, round ${n}?`)),
    { via: "history" },
  )
  await store.searchIndex.fillSearchIndex({})
  return store
}

const refs = async (store: MessageStore, text: string, extra: Partial<SearchAllRequest> = {}) =>
  (
    await searchAll(store, account, {
      text,
      limit: 5,
      only: ["messages"],
      later: false,
      now: Date.parse("2025-06-01T00:00:00.000Z"),
      ...extra,
    })
  ).items.map(({ ref }) => ref)

describe("search all's person chat on top", () => {
  it("puts the named person's private chat first, and keeps the other hits below", async () => {
    const store = await seeded()
    const plain = await refs(store, "when is the coffee cupping at Boss Shen's shop?", { quick: true })
    expect(plain.filter((ref) => ref.includes("/d800/"))).toEqual([])

    const found = await refs(store, "when is the coffee cupping at Boss Shen's shop?")
    expect(found.slice(0, 2).sort()).toEqual(["msg:synthetic/500/d800/1", "msg:synthetic/500/d800/2"])
    expect(found.slice(2).every((ref) => ref.includes("/g1/"))).toBe(true)
  })

  it("keeps the person's chat on top: a hit inside a named period passes only the hit above it", async () => {
    const store = await seeded()
    await store.messages.saveMessages(
      account,
      "g1",
      [
        {
          ...message("g1", "9", 1, "The coffee cupping at the shop moved to March 20"),
          timestamp: "2025-03-15T10:00:00.000Z",
        },
      ],
      { via: "history" },
    )
    await store.searchIndex.fillSearchIndex({})
    const found = await refs(store, "when is the coffee cupping at Boss Shen's shop in March?")
    expect(found.slice(0, 3)).toEqual([
      "msg:synthetic/500/d800/2",
      "msg:synthetic/500/g1/9",
      "msg:synthetic/500/d800/1",
    ])
  })

  it("reads a name part as written in the person's own name, never a relation or a longer name", async () => {
    const store = await seeded()
    const names = async (text: string) => (await peopleNamed(store, [account], text)).map(({ name }) => name)
    expect(await names("what day is the cuping at Shen Xinyi's cafe")).toEqual(["Shen Xinyi"])
    expect(await names("when does my sister arrive?")).toEqual([])
    expect(await names("when do we check in at Shenzhen?")).toEqual([])
  })

  it("never reads an ordinary word as a name part, while a lowercase name still is one", async () => {
    const store = await seeded()
    const names = async (text: string) => (await peopleNamed(store, [account], text)).map(({ name }) => name)
    expect(await names("when is the coffee cupping at Boss Shen's shop?")).toEqual(["Shen Xinyi"])
    expect(await names("what day is xinran comming home")).toEqual(["Xinran"])
  })

  it("reads the index state and the person's chat once for the whole search", async () => {
    const store = await seeded()
    const { searchIndex, chats } = store
    const calls = { words: 0, stems: 0, chats: 0 }
    const counted = {
      ...store,
      searchIndex: {
        ...searchIndex,
        searchIndexState: () => {
          calls.words += 1
          return searchIndex.searchIndexState()
        },
        stemsState: () => {
          calls.stems += 1
          return searchIndex.stemsState()
        },
      },
      chats: {
        ...chats,
        chats: (...args: Parameters<typeof chats.chats>) => {
          calls.chats += 1
          return chats.chats(...args)
        },
      },
    } as MessageStore
    await refs(counted, "when is the coffee cupping at Boss Shen's shop?")
    // One for the coverage of every chat, one to find the person's chat: each step asked again before.
    expect(calls).toEqual({ words: 1, stems: 1, chats: 2 })
  })

  it("adds nothing for a query with a field, which says where to look", async () => {
    const store = await seeded()
    expect(await peopleNamed(store, [account], "chat:g1 Shen cupping")).toEqual([])
  })

  it("finds the person of a dialog that records no members, as `tg import` and a Telegram sync save it", async () => {
    const telegram: AccountKey = { provider: "telegram", account: "500" }
    const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "search-all-person-")), "store.db") })
    live.push(store)
    await store.people.savePeople(telegram, [
      { id: "500", name: "Feng Haoran" },
      { id: "800", name: "Shen Xinyi" },
    ])
    await store.chats.saveChats(telegram, [chat("800", "dialog", "Shen Xinyi"), chat("-1", "group", "Coffee lovers")])
    await store.messages.saveMessages(
      telegram,
      "800",
      [{ ...message("800", "1", 8, "Haoran, the Baoshan cupping is on Saturday the 10th"), senderId: "800" }],
      { via: "import" },
    )
    await store.messages.saveMessages(
      telegram,
      "-1",
      [1, 2, 3].map((n) => message("-1", String(n), n, `When is the coffee cupping at the shop, round ${n}?`)),
      { via: "import" },
    )
    await store.searchIndex.fillSearchIndex({})

    expect(await peopleNamed(store, [telegram], "when is the coffee cupping at Boss Shen's shop?")).toEqual([
      { account: telegram, id: "800", chatId: "800", name: "Shen Xinyi" },
    ])
    const { items } = await searchAll(store, telegram, {
      text: "when is the coffee cupping at Boss Shen's shop?",
      limit: 5,
      only: ["messages"],
      later: false,
      now: Date.parse("2025-06-01T00:00:00.000Z"),
    })
    expect(items[0]?.ref).toBe("msg:telegram/500/800/1")
  })

  it("does not take a bot or a service account for the person a question names", async () => {
    const telegram: AccountKey = { provider: "telegram", account: "500" }
    const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "search-all-person-")), "store.db") })
    live.push(store)
    await store.people.savePeople(telegram, [
      { id: "500", name: "Feng Haoran" },
      { id: "93372553", name: "BotFather" },
      { id: "777000", name: "Telegram Notifications" },
      { id: "801", name: "Shen Bot", isBot: true },
      { id: "802", name: "Shen Ltd" },
      { id: "803", name: "Shen Xinyi" },
    ])
    await store.chats.saveChats(telegram, [
      { ...chat("93372553", "dialog", "BotFather"), providerMetadata: { isBot: true } },
      { ...chat("777000", "dialog", "Telegram Notifications"), providerMetadata: { peerKind: "service" } },
      chat("801", "dialog", "Shen Bot"),
      chat("802", "dialog", "Shen Ltd"),
      chat("803", "dialog", "Shen Xinyi"),
    ])

    expect(await peopleNamed(store, [telegram], "what did Telegram notifications say about the login?")).toEqual([])
    expect(await peopleNamed(store, [telegram], "when is the cupping at Boss Shen's shop?")).toEqual([
      { account: telegram, id: "803", chatId: "803", name: "Shen Xinyi" },
    ])
    expect(await store.people.countContacts(telegram)).toBe(5)
  })
})
