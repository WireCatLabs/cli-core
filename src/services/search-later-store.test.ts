import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { Chat, ChatKind, Message } from "../domain/models.js"
import { type AccountKey, type MessageStore, openStore } from "../store/store.js"
import { withLater } from "./search-later.js"

const account: AccountKey = { provider: "synthetic", account: "500" }
const live: MessageStore[] = []
afterEach(async () => {
  for (const store of live.splice(0)) await store.close()
})

const chat = (id: string, kind: ChatKind, participantsCount: number | null = null): Chat => ({
  id,
  title: id,
  kind,
  unreadCount: 0,
  lastMessageAt: null,
  participantsCount,
})

const said = (id: string, minute: number, sender: string, text: string, more: Partial<Message> = {}): Message => ({
  id,
  chatId: "",
  senderId: sender,
  senderName: sender,
  timestamp: new Date(Date.UTC(2026, 11, 10, 9, minute)).toISOString(),
  editedAt: null,
  text,
  outgoing: sender === "500",
  attachments: [],
  replyTo: null,
  forwardedFrom: null,
  reactions: null,
  ...more,
})

const POST = "Looking for a designer for a landing page"
const AD = "Websites on Tilda from 15,000, see my profile"

const seeded = async () => {
  const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "search-later-")), "store.db") })
  live.push(store)
  await store.accounts.saveAccount(account, { name: "synthetic" })
  await store.chats.saveChats(account, [
    chat("jobs", "group", 48_000),
    chat("ann", "dialog"),
    chat("family", "group", 4),
    chat("club", "group"),
    chat("market", "group"),
  ])
  const save = (id: string, messages: Message[]) =>
    store.messages.saveMessages(
      account,
      id,
      messages.map((one) => ({ ...one, chatId: id })),
      { via: "history" },
    )
  await save("jobs", [
    said("1", 0, "ana", POST),
    said("2", 1, "bob", AD),
    said("3", 10, "cid", POST),
    said("4", 11, "dan", "Sent you my portfolio", { replyToId: "3" }),
    said("5", 20, "eve", POST),
    said("6", 21, "eve", "Budget is 500, two weeks"),
    said("7", 30, "fay", POST),
    said("8", 31, "500", "I can do it"),
  ])
  await save("ann", [said("1", 0, "ann", POST), said("2", 1, "ann", "ok")])
  await save("family", [said("1", 0, "mum", POST), said("2", 1, "dad", "ask Ola, she did ours")])
  await save("club", [
    said("1", 0, "gil", "Parking at the race is 37"),
    said("2", 1, "hal", "Wasn't it 35?"),
    said("3", 2, "ivy", "It was 35 last year"),
  ])
  await save("market", [
    ...Array.from({ length: 30 }, (_, n) => said(String(n + 1), n, `seller${n}`, AD)),
    said("31", 31, "gil", POST),
    said("32", 32, "hal", AD),
  ])
  await store.searchIndex.fillSearchIndex({})
  return store
}

const ref = (chatId: string, id: string) => `msg:synthetic/500/${chatId}/${id}`

describe("search all --later on a store", () => {
  const laterOf = async (store: MessageStore, hits: string[]) =>
    (
      await withLater(
        store.searchIndex.later(),
        hits.map((one) => ({ ref: one, kind: "message" })),
        Date.UTC(2026, 11, 11),
      )
    ).map((item) => item.later?.map((one) => one.ref) ?? [])

  it("drops the advert that follows a job post in a group, and keeps a reply, the sender's own and the owner's", async () => {
    const store = await seeded()
    const hits = [ref("jobs", "1"), ref("jobs", "3"), ref("jobs", "5"), ref("jobs", "7"), ref("ann", "1")]
    // The owner's "I can do it" answers job post 7: other posts came between it and posts 1, 3 and 5.
    expect(await laterOf(store, hits)).toEqual([
      [],
      [ref("jobs", "4")],
      [ref("jobs", "6")],
      [ref("jobs", "8")],
      [ref("ann", "2")],
    ])
  })

  it("keeps any next message of a group known to be small", async () => {
    const store = await seeded()
    expect(await laterOf(store, [ref("family", "1")])).toEqual([[ref("family", "2")]])
  })

  it("sizes a group with no member count by the senders of its last 20 messages up to the hit", async () => {
    const store = await seeded()
    expect(await laterOf(store, [ref("club", "1"), ref("market", "31")])).toEqual([
      [ref("club", "2"), ref("club", "3")],
      [],
    ])
  })

  it("counts the records holding a word up to the cap, and names no word no record holds", async () => {
    const store = await seeded()
    const docs = await store.searchIndex.later().docs(["parking", "budget", "websites", "tilda", "nowhere"], 4)
    // "parking" and "budget" are each in one message; the advert is in 33, read no further than the cap.
    expect(docs).toEqual(
      new Map([
        ["parking", 1],
        ["budget", 1],
        ["websites", 4],
        ["tilda", 4],
      ]),
    )
  })
})
