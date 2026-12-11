import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { Chat, Message } from "../domain/models.js"
import { type AccountKey, type MessageStore, openStore } from "../store/store.js"
import { searchStore } from "./messages-archive-search.js"

const account: AccountKey = { provider: "telegram", account: "100" }
const live: MessageStore[] = []
afterEach(async () => {
  for (const store of live.splice(0)) await store.close()
})

const chat = (id: string, title: string): Chat => ({
  id,
  title,
  kind: "group",
  unreadCount: 0,
  lastMessageAt: null,
  participantsCount: null,
})
const message = (id: string, chatId: string, senderId: string, senderName: string): Message => ({
  id,
  chatId,
  senderId,
  senderName,
  timestamp: new Date(Date.UTC(2026, 0, 1, 10, Number(id))).toISOString(),
  editedAt: null,
  text: `note ${id}`,
  outgoing: false,
  attachments: [],
  replyTo: null,
  forwardedFrom: null,
  reactions: null,
})

const SENDERS: [string, string][] = [
  ["300", "Станислав"],
  ["301", "станислав"],
  ["302", "Станислав Соколов"],
  ["303", "Иван Петров"],
]

const seeded = async () => {
  const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "lucene-names-")), "messages.db") })
  live.push(store)
  await store.chats.saveChats(account, [chat("1", "Отчёты Q1"), chat("2", "Отчеты Q2"), chat("3", "Семья")])
  await store.messages.saveMessages(
    account,
    "1",
    SENDERS.map(([id, name], at) => message(String(at + 1), "1", id, name)),
    { via: "history" },
  )
  await store.messages.saveMessages(account, "2", [message("10", "2", "303", "Иван Петров")], { via: "history" })
  await store.messages.saveMessages(account, "3", [message("20", "3", "302", "Станислав Соколов")], { via: "history" })
  return store
}
const ids = async (store: MessageStore, text: string) =>
  (await searchStore(store, account, { text, limit: 50 })).items.map(({ id }) => Number(id)).sort((a, b) => a - b)
const failure = async (store: MessageStore, text: string) =>
  searchStore(store, account, { text, limit: 50 }).then(
    () => undefined,
    (error: unknown) => error as { code: string; message: string; details: Record<string, unknown> },
  )

describe("name patterns in from: and chat:", () => {
  it("**from:Станислав*** finds everyone whose name starts so, and *Соколов* anywhere in it", async () => {
    const store = await seeded()
    expect(await ids(store, "from:Станислав*")).toEqual([1, 2, 3, 20])
    expect(await ids(store, "from:*Соколов*")).toEqual([3, 20])
    expect(await ids(store, "from:*соколов")).toEqual([3, 20])
    expect(await ids(store, "from:Станислав\\ С*")).toEqual([3, 20])
    expect(await ids(store, "from:Ст?нислав")).toEqual([1, 2])
    expect(await ids(store, "from:Станислав* NOT from:*Соколов")).toEqual([1, 2])
    expect(await ids(store, "chat:3 AND from:(Ив* OR Ст*)")).toEqual([20])
  })

  it("**chat:*отчет*** finds every chat whose title holds it, ё read as е", async () => {
    const store = await seeded()
    expect(await ids(store, "chat:*отчет*")).toEqual([1, 2, 3, 4, 10])
    expect(await ids(store, "chat:Сем*")).toEqual([20])
  })

  it("keeps an exact from: name, and lists the names that only contain it when it is ambiguous", async () => {
    const store = await seeded()
    expect(await ids(store, 'from:"Иван Петров"')).toEqual([4, 10])
    expect(await ids(store, "from:303")).toEqual([4, 10])
    const error = await failure(store, 'from:"Станислав"')
    expect(error?.code).toBe("validation_error")
    expect(((error?.details.candidates ?? []) as { id: string }[]).map(({ id }) => id).sort()).toEqual([
      "300",
      "301",
      "302",
    ])
  })

  it("refuses a pattern that fits nobody, naming the near names, or too many people", async () => {
    const store = await seeded()
    const missing = await failure(store, "from:Станилсав*")
    expect(missing?.code).toBe("not_found")
    expect(missing?.message).toContain("Станислав")
    expect(missing?.details.candidates).toContainEqual({ id: "300", name: "Станислав", username: null })
    await store.messages.saveMessages(
      account,
      "3",
      Array.from({ length: 51 }, (_, at) => message(String(100 + at), "3", String(1000 + at), `Bot ${at}`)),
      { via: "history" },
    )
    const broad = await failure(store, "from:Bot*")
    expect(broad?.details.reason).toBe("query.too-large")
    expect(broad?.message).toContain("more than 50")
  })

  it("says a chat title the store does not hold is not in it, with when the chat list was read, and no near title", async () => {
    const store = await seeded()
    const never = await failure(store, 'note chat:"Отчёты Q3"')
    expect(never?.code).toBe("not_found")
    expect(never?.message).toContain(
      `no chat titled "Отчёты Q3" in the store (telegram:100 chat list never read in full)`,
    )
    expect(never?.message).toContain("`tg <profile> chats show 'Отчёты Q3'`")
    expect(never?.message).not.toMatch(/Q1|Q2/u)
    await store.chats.markChatsLeft(account, ["1", "2", "3"])
    const read = await failure(store, "note chat:Q3*")
    expect(read?.message).toMatch(
      /^no chat titled "Q3\*" in the store \(telegram:100 chat list last read in full \d{4}-\d\d-\d\d \d\d:\d\d UTC\)/u,
    )
    const part = await failure(store, "note chat:Q1*")
    expect(part?.message).toContain("write chat:*Q1* for a part of it")
    expect(part?.message).not.toContain("near:")
  })

  it("lets topic: lean on a pattern that fits one chat only", async () => {
    const store = await seeded()
    expect(await ids(store, "chat:Сем* AND topic:42")).toEqual([])
    expect((await failure(store, "chat:*отчет* AND topic:42"))?.message).toContain("query.topic-scope")
  })

  it("finds *word* in a large vocabulary, and refuses a part under three letters with the word's start as the way out", async () => {
    const store = await seeded()
    expect(await ids(store, "*ote")).toEqual([1, 2, 3, 4, 10, 20])
    const words = Array.from({ length: 10_001 }, (_, at) => `w${at.toString(36)}x`)
    await store.messages.saveMessages(
      account,
      "3",
      [{ ...message("30", "3", "303", "Иван Петров"), text: words.join(" ") }],
      {
        via: "history",
      },
    )
    expect(await ids(store, "*note*")).toEqual([1, 2, 3, 4, 10, 20])
    const short = await failure(store, "*no*")
    expect(short?.details.reason).toBe("query.too-large")
    expect(short?.message).toContain("three or more between the stars")
    expect(short?.message).toContain("no*")
  })
})
