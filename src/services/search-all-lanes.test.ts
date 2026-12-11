import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { Chat, Message } from "../domain/models.js"
import { type AccountKey, type MessageStore, openStore } from "../store/store.js"
import type { MeaningLane } from "./messages-discovery.js"
import { searchAll } from "./search-all.js"

const account: AccountKey = { provider: "synthetic", account: "500" }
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

const message = (chatId: string, id: string, text: string): Message => ({
  id,
  chatId,
  senderId: "900",
  senderName: "Ana Lopez",
  timestamp: `2025-05-${String(Number(id) + 1).padStart(2, "0")}T10:00:00.000Z`,
  editedAt: null,
  text,
  outgoing: false,
  attachments: [],
  replyTo: null,
  forwardedFrom: null,
  reactions: null,
})

const seeded = async () => {
  const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "search-all-lanes-")), "store.db") })
  live.push(store)
  await store.accounts.saveAccount(account, { name: "synthetic" })
  await store.chats.saveChats(account, [chat("boats", "Boat club"), chat("home", "Home")])
  await store.messages.saveMessages(
    account,
    "boats",
    [
      message("boats", "1", "the boat deposit is paid"),
      message("boats", "2", "who keeps the marina keys"),
      message("boats", "3", "ok"),
    ],
    { via: "history" },
  )
  await store.messages.saveMessages(account, "home", [message("home", "1", "the plumber comes on friday")], {
    via: "history",
  })
  await store.searchIndex.fillSearchIndex({})
  return store
}

const refs = async (store: MessageStore, text: string, options: { exact?: true; meaning?: MeaningLane } = {}) =>
  (
    await searchAll(
      store,
      account,
      { text, limit: 10, only: ["messages"], later: false, own: false, ...(options.exact ? { exact: true } : {}) },
      {},
      undefined,
      options.meaning,
    )
  ).items.map(({ ref }) => ref)

describe("search all's messages for a sentence", () => {
  it("finds the messages that hold some of a sentence's words, with no question word in it", async () => {
    const store = await seeded()

    expect(await refs(store, "the boat deposit receipt from last spring")).toEqual(["msg:synthetic/500/boats/1"])
  })

  it("keeps exact, quoted and short queries to every word", async () => {
    const store = await seeded()

    expect(await refs(store, "the boat deposit receipt from last spring", { exact: true })).toEqual([])
    expect(await refs(store, '"boat deposit receipt" last spring')).toEqual([])
    expect(await refs(store, "boat deposit receipt")).toEqual([])
  })

  it("ranks a rare word in another form above a common word as typed", async () => {
    const store = await seeded()
    await store.messages.saveMessages(
      account,
      "home",
      [
        ...[2, 3, 4, 5, 6].map((n) => message("home", String(n), `winter dinner number ${n} on friday`)),
        message("home", "7", "two moorings are left at the north pier"),
      ],
      { via: "history" },
    )
    await store.searchIndex.fillSearchIndex({})

    const found = await refs(store, "who has a mooring for this winter")

    expect(found[0]).toBe("msg:synthetic/500/home/7")
  })
})
