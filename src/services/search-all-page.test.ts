import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { allHitItem } from "../cli/messenger/search-answers.js"
import type { Chat, Message } from "../domain/models.js"
import { type AccountKey, type MessageStore, openStore } from "../store/store.js"
import { searchLucene } from "./messages-search.js"
import { type SearchAllItem, searchAll } from "./search-all.js"
import { DEFAULT_PAGE_HITS, pageOf, withOwnSlots } from "./search-all-page.js"

const hit = (ref: string, text = "a short line"): SearchAllItem => ({
  kind: ref.startsWith("msg:") ? "message" : "note",
  ref,
  provider: "synthetic",
  account: "500",
  title: null,
  timestamp: null,
  text,
  foundBy: ["words"],
})

const inChat = (chat: string, id: number) => hit(`msg:synthetic/500/${chat}/${id}`)

describe("a page of search all", () => {
  it("lists the hits in rank order, however many come from one chat", () => {
    const ordered = [hit("note:1"), ...[1, 2, 3, 4, 5, 6].map((id) => inChat("busy", id)), inChat("quiet", 1)]
    const page = pageOf(ordered, { offset: 0, limit: 5 })
    expect(page.items).toEqual(ordered.slice(0, 5))
    expect(page.next).toBe(5)
    expect(pageOf(ordered, { offset: 5, limit: 5 })).toEqual({ items: ordered.slice(5), next: ordered.length })
  })

  it("holds DEFAULT_PAGE_HITS on a page at the default limit, and the asked limit otherwise", () => {
    const ordered = Array.from({ length: 30 }, (_, id) => inChat("busy", id))
    expect(pageOf(ordered, { offset: 0, limit: 10, defaultPage: true }).items).toHaveLength(DEFAULT_PAGE_HITS)
    expect(pageOf(ordered, { offset: 0, limit: 10 }).items).toHaveLength(10)
    expect(pageOf(ordered, { offset: 0, limit: 25, defaultPage: true }).items).toHaveLength(25)
  })

  it("gives the owner's own messages their slots when they score near the page", () => {
    const page = pageOf([hit("note:1"), inChat("busy", 1), inChat("busy", 2), inChat("busy", 3)], {
      offset: 0,
      limit: 4,
    })
    const own = [inChat("busy", 9), inChat("mine", 1)]
    const near = new Map([
      ["msg:synthetic/500/busy/9", 0.6],
      ["msg:synthetic/500/mine/1", 0.55],
    ])
    expect(withOwnSlots(page, own, near, new Map([["note:1", 0.6]])).map(({ ref }) => ref)).toEqual([
      ...page.items.map(({ ref }) => ref),
      "msg:synthetic/500/busy/9",
      "msg:synthetic/500/mine/1",
    ])
    const far = new Map([["msg:synthetic/500/mine/1", 0.3]])
    expect(withOwnSlots(page, own, far, new Map([["note:1", 0.6]]))).toHaveLength(page.items.length)
  })
})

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

const message = (chatId: string, id: string, text: string, outgoing = false): Message => ({
  id,
  chatId,
  senderId: outgoing ? "500" : "900",
  senderName: outgoing ? "Owner Person" : "Ana Lopez",
  timestamp: `2025-05-${String(Number(id) + 1).padStart(2, "0")}T10:00:00.000Z`,
  editedAt: null,
  text,
  outgoing,
  attachments: [],
  replyTo: null,
  forwardedFrom: null,
  reactions: null,
})

const seeded = async () => {
  const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "search-all-page-")), "store.db") })
  live.push(store)
  await store.accounts.saveAccount(account, { name: "synthetic" })
  await store.chats.saveChats(account, [chat("d1", "dialog", "Ana Lopez"), chat("news", "channel", "Boat news")])
  await store.messages.saveMessages(
    account,
    "d1",
    [message("d1", "1", "the boat deposit is paid", true), message("d1", "2", "thanks, the boat deposit arrived")],
    { via: "history" },
  )
  await store.messages.saveMessages(
    account,
    "news",
    [1, 2, 3, 4, 5, 6].map((n) => message("news", String(n), `boat deposit news number ${n}`)),
    { via: "history" },
  )
  await store.searchIndex.fillSearchIndex({})
  return store
}

describe("search all's message lines", () => {
  it("says who wrote to whom in a private chat, and lists every hit of a busy chat", async () => {
    const store = await seeded()
    const found = await searchAll(store, account, {
      text: "boat deposit",
      limit: 8,
      only: ["messages"],
      later: false,
      own: false,
    })
    const byRef = new Map(found.items.map((item) => [item.ref, item]))
    expect(byRef.get("msg:synthetic/500/d1/1")).toMatchObject({ direction: "me → Ana Lopez" })
    expect(byRef.get("msg:synthetic/500/d1/2")).toMatchObject({ direction: "Ana Lopez → me" })
    expect(found.items.filter(({ ref }) => ref.includes("/news/"))).toHaveLength(6)
  })

  // A bot's digest that named a person was read as that person's own message (benchmark miss U9, 2026-12-11).
  it("marks a hit a bot sent, and no other", async () => {
    const store = await seeded()
    await store.chats.saveChats(account, [chat("b1", "dialog", "Digest Bot")])
    await store.messages.saveMessages(
      account,
      "b1",
      [{ ...message("b1", "1", "boat deposit: Ana Lopez sent the report"), senderId: "901", senderName: "Digest Bot" }],
      { via: "history" },
    )
    await store.searchIndex.fillSearchIndex({})
    const found = await searchAll(store, account, { text: "boat deposit", limit: 20, only: ["messages"], own: false })
    const items = found.items.map(allHitItem)
    expect(items.filter((item) => "sender_is_bot" in item).map(({ ref }) => ref)).toEqual(["msg:synthetic/500/b1/1"])
    expect(items.find(({ ref }) => ref === "msg:synthetic/500/b1/1")).toMatchObject({ sender_is_bot: true })
  })

  it("reads a chat named with its account in that account only, when another account holds the same id", async () => {
    const store = await seeded()
    const other: AccountKey = { provider: "synthetic", account: "501" }
    await store.accounts.saveAccount(other, { name: "synthetic two" })
    await store.chats.saveChats(other, [chat("news", "channel", "Boat news")])
    await store.messages.saveMessages(other, "news", [message("news", "9", "boat deposit elsewhere")], {
      via: "history",
    })
    await store.searchIndex.fillSearchIndex({})
    const query = `boat deposit chat:"synthetic/500/news"`
    const found = await searchLucene(store, account, { text: query, limit: 20, accounts: [account, other] })
    expect(found.items.map(({ id }) => id).sort()).toEqual(["1", "2", "3", "4", "5", "6"])
  })

  it("gives the owner's own message a slot below a page that other chats filled", async () => {
    const store = await seeded()
    const ask = (own?: false) =>
      searchAll(store, account, {
        text: "boat deposit",
        limit: 3,
        only: ["messages"],
        later: false,
        ...(own === undefined ? {} : { own }),
      })
    const without = (await ask(false)).items.map(({ ref }) => ref)
    const withOwn = (await ask()).items.map(({ ref }) => ref)
    expect(without).not.toContain("msg:synthetic/500/d1/1")
    expect(withOwn.slice(0, without.length)).toEqual(without)
    expect(withOwn).toContain("msg:synthetic/500/d1/1")
  })
})
