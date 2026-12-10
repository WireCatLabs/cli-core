import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { Chat, Message } from "../domain/models.js"
import { type AccountKey, type MessageStore, openStore } from "../store/store.js"
import type { MeaningLane } from "./messages-discovery.js"
import { searchLucene } from "./messages-search.js"
import { type SearchAllItem, type SearchAllRecordItem, searchAll } from "./search-all.js"
import { CHAT_HITS, pageOf, STRETCH_CHARS, STRETCH_MARGIN, TOP_CHAT_HITS, withOwnSlots } from "./search-all-page.js"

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
  it("shows at most CHAT_HITS of one chat, fills the page from the next chats and counts the rest", () => {
    const ordered = [hit("note:1"), ...[1, 2, 3, 4, 5, 6].map((id) => inChat("busy", id)), inChat("quiet", 1)]
    const page = pageOf(ordered, { offset: 0, limit: 5, scores: new Map() })
    expect(page.items.map(({ ref }) => ref)).toEqual([
      "note:1",
      ...[1, 2, 3].map((id) => `msg:synthetic/500/busy/${id}`),
      "msg:synthetic/500/quiet/1",
    ])
    expect(page.folded).toEqual(new Map([["msg:synthetic/500/busy", 6 - CHAT_HITS]]))
    expect(page.next).toBe(ordered.length)
  })

  it("lets the chat of the page's best hit show TOP_CHAT_HITS, the other chats CHAT_HITS", () => {
    const ordered = [
      ...[1, 2, 3, 4, 5, 6, 7].map((id) => inChat("top", id)),
      ...[1, 2, 3, 4].map((id) => inChat("next", id)),
      hit("note:1"),
    ]
    const page = pageOf(ordered, { offset: 0, limit: 9, scores: new Map() })
    expect(page.items.map(({ ref }) => ref)).toEqual([
      ...[1, 2, 3, 4, 5].map((id) => `msg:synthetic/500/top/${id}`),
      ...[1, 2, 3].map((id) => `msg:synthetic/500/next/${id}`),
      "note:1",
    ])
    expect(page.folded).toEqual(
      new Map([
        ["msg:synthetic/500/top", 7 - TOP_CHAT_HITS],
        ["msg:synthetic/500/next", 4 - CHAT_HITS],
      ]),
    )
  })

  it("folds nothing when no other hit could take the place", () => {
    const ordered = [hit("note:1"), ...[1, 2, 3, 4, 5, 6, 7, 8].map((id) => inChat("one", id))]
    const page = pageOf(ordered, { offset: 0, limit: 8, scores: new Map() })
    expect(page.items.map(({ ref }) => ref)).toEqual([
      "note:1",
      ...[1, 2, 3, 4, 5, 6, 7].map((id) => `msg:synthetic/500/one/${id}`),
    ])
    expect(page.folded).toEqual(new Map([["msg:synthetic/500/one", 1]]))
  })

  it("stretches past the limit while hits stay close to the best, and stops at a sharp drop", () => {
    const ordered = [1, 2, 3, 4, 5, 6].map((id) => hit(`note:${id}`))
    const scores = new Map([
      ["note:1", 0.6],
      ["note:2", 0.59],
      ["note:3", 0.585],
      ["note:4", 0.58],
      ["note:5", 0.5],
      ["note:6", 0.58],
    ])
    const page = pageOf(ordered, { offset: 0, limit: 2, stretch: 6, scores })
    expect(page.items.map(({ ref }) => ref)).toEqual(["note:1", "note:2", "note:3", "note:4"])
    expect(page.next).toBe(4)
    expect(pageOf(ordered, { offset: 0, limit: 2, scores }).items).toHaveLength(2)
  })

  it("never stretches past the margin under the best nor past the text budget", () => {
    const far = [1, 2, 3, 4].map((id) => hit(`note:${id}`))
    const scores = new Map([
      ["note:1", 0.6],
      ["note:2", 0.59],
      ["note:3", 0.58],
      ["note:4", 0.6 - STRETCH_MARGIN - 0.001],
    ])
    expect(pageOf(far, { offset: 0, limit: 1, stretch: 4, scores }).items).toHaveLength(3)
    const long = [hit("note:1", "x".repeat(STRETCH_CHARS - 10)), hit("note:2", "y".repeat(20))]
    const close = new Map([
      ["note:1", 0.6],
      ["note:2", 0.6],
    ])
    expect(pageOf(long, { offset: 0, limit: 1, stretch: 2, scores: close }).items).toHaveLength(1)
  })

  it("gives the owner's own messages their slots when they score near the page, never past a full chat", () => {
    const page = pageOf([hit("note:1"), inChat("full", 1), inChat("full", 2), inChat("full", 3)], {
      offset: 0,
      limit: 4,
      scores: new Map([["note:1", 0.6]]),
    })
    const own = [inChat("full", 9), inChat("mine", 1)]
    const near = new Map([
      ["msg:synthetic/500/full/9", 0.6],
      ["msg:synthetic/500/mine/1", 0.55],
    ])
    expect(withOwnSlots(page, own, near, new Map([["note:1", 0.6]])).map(({ ref }) => ref)).toEqual([
      ...page.items.map(({ ref }) => ref),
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
  it("says who wrote to whom in a private chat, and folds a busy chat with the command that lists it", async () => {
    const store = await seeded()
    const found = await searchAll(store, account, {
      text: "boat deposit",
      limit: 7,
      only: ["messages"],
      later: false,
      own: false,
    })
    const byRef = new Map(found.items.map((item) => [item.ref, item]))
    expect(byRef.get("msg:synthetic/500/d1/1")).toMatchObject({ direction: "me → Ana Lopez" })
    expect(byRef.get("msg:synthetic/500/d1/2")).toMatchObject({ direction: "Ana Lopez → me" })
    const news = found.items.filter(({ ref }) => ref.includes("/news/"))
    expect(found.items[0]?.ref).toContain("/news/")
    expect(news).toHaveLength(TOP_CHAT_HITS)
    expect(news.at(-1)).toMatchObject({
      moreInChat: {
        count: 6 - TOP_CHAT_HITS,
        line: `wcat search all 'chat:"synthetic/500/news" boat deposit' --only messages --compact`,
      },
    })
    expect(news.slice(0, -1).every((item) => !("moreInChat" in item))).toBe(true)
  })

  it("folds a count its command lists in full, meaning's hits included, and that command folds nothing", async () => {
    const store = await seeded()
    await store.messages.saveMessages(account, "news", [message("news", "7", "the harbour fee is settled")], {
      via: "history",
    })
    await store.searchIndex.fillSearchIndex({})
    const news = (id: string, score: number) => ({ ...account, chatId: "news", id, score })
    const meaning: MeaningLane = async () => ({
      model: "e5-small",
      // Last: the one hit that only meaning finds is the one a page break leaves behind.
      ranked: [...[1, 2, 3, 4, 5, 6].map((id) => news(String(id), 0.9 - id / 100)), news("7", 0.8)],
    })
    const ask = (text: string, limit: number, offset = 0) =>
      searchAll(
        store,
        account,
        { text, limit, offset, only: ["messages"], later: false, own: false },
        {},
        undefined,
        meaning,
      )
    const found = await ask("boat deposit", 7)
    const shown = found.items.filter(({ ref }) => ref.includes("/news/"))
    const fold = (shown.at(-1) as SearchAllRecordItem | undefined)?.moreInChat
    expect(fold?.count).toBeGreaterThan(0)
    const scoped = `chat:"synthetic/500/news" boat deposit`
    expect(fold?.line).toContain(scoped)
    const listed: SearchAllItem[] = []
    for (let offset: number | undefined = 0; offset !== undefined; ) {
      const page = await ask(scoped, TOP_CHAT_HITS + 1, offset)
      listed.push(...page.items)
      offset = page.nextOffset
    }
    expect(listed.some((item) => "moreInChat" in item)).toBe(false)
    expect(new Set(listed.map(({ ref }) => ref))).toEqual(
      new Set([1, 2, 3, 4, 5, 6, 7].map((id) => `msg:synthetic/500/news/${id}`)),
    )
    expect(listed.length).toBeGreaterThanOrEqual(shown.length + (fold?.count ?? 0))
  })

  it("prints a fold command that lists the folded hits when the question holds query syntax", async () => {
    const store = await seeded()
    const ask = (text: string, limit: number, offset = 0) =>
      searchAll(store, account, { text, limit, offset, only: ["messages"], later: false, own: false })
    for (const question of [
      "boat deposit / what was it?",
      'the "boat deposit, what was it?',
      "boat deposit news) what?",
    ]) {
      const shown = (await ask(question, 7)).items.filter(({ ref }) => ref.includes("/news/"))
      const fold = (shown.at(-1) as SearchAllRecordItem | undefined)?.moreInChat
      expect(fold?.count ?? 0, question).toBeGreaterThan(0)
      const quoted = /^wcat search all '(.*)' --only messages --compact$/su.exec(fold?.line ?? "")?.[1]
      const scoped = (quoted ?? "").replaceAll(`'\\''`, "'")
      const listed: SearchAllItem[] = []
      for (let offset: number | undefined = 0; offset !== undefined; ) {
        const page = await ask(scoped, TOP_CHAT_HITS + 1, offset)
        expect(page.skipped, question).toEqual([])
        listed.push(...page.items)
        offset = page.nextOffset
      }
      expect(
        listed.every(({ ref }) => ref.includes("/news/")),
        question,
      ).toBe(true)
      expect(
        listed.map(({ ref }) => ref),
        question,
      ).toEqual(expect.arrayContaining(shown.map(({ ref }) => ref)))
      expect(listed.length, question).toBeGreaterThanOrEqual(shown.length + (fold?.count ?? 0))
    }
  })

  it("names the folded chat with its account, so its command reads that chat when another account holds the same id", async () => {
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
