import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { Message } from "../domain/models.js"
import { type AccountKey, type MessageStore, openStore } from "../store/store.js"
import { type SearchAllRequest, searchAll } from "./search-all.js"

const account: AccountKey = { provider: "synthetic", account: "500" }
const live: MessageStore[] = []
afterEach(async () => {
  for (const store of live.splice(0)) await store.close()
})

const message = (chatId: string, id: string, timestamp: string, text: string): Message => ({
  id,
  chatId,
  senderId: "700",
  senderName: "Alice Example",
  timestamp,
  editedAt: null,
  text,
  outgoing: false,
  attachments: [],
  replyTo: null,
  forwardedFrom: null,
  reactions: null,
})

const booked = async () => {
  const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "search-all-later-")), "store.db") })
  live.push(store)
  await store.accounts.saveAccount(account, { name: "synthetic" })
  const chat = (id: string) => ({
    id,
    title: `Chat ${id}`,
    kind: "group" as const,
    unreadCount: 0,
    lastMessageAt: null,
    participantsCount: 2,
  })
  await store.chats.saveChats(account, [chat("1"), chat("2")])
  await store.messages.saveMessages(
    account,
    "1",
    [message("1", "1", "2025-05-28T12:40:00.000Z", "Booked a window table at Wenheyou for our anniversary dinner")],
    { via: "history" },
  )
  await store.messages.saveMessages(
    account,
    "2",
    [
      message("2", "1", "2025-05-29T09:00:00.000Z", "Running late for standup"),
      message("2", "2", "2025-06-03T18:15:00.000Z", "Cancelled Wenheyou, booked the rooftop at Huayuan Hotel instead"),
    ],
    { via: "history" },
  )
  await store.searchIndex.fillSearchIndex({})
  return store
}

const search = async (store: MessageStore, extra: Partial<SearchAllRequest> = {}) =>
  (
    await searchAll(store, account, {
      text: "anniversary dinner",
      limit: 10,
      only: ["messages"],
      exact: true,
      now: Date.parse("2025-12-01T00:00:00.000Z"),
      ...extra,
    })
  ).items

describe("search all's later records", () => {
  it("puts the cancellation from another chat under the booking by default", async () => {
    const [first] = await search(await booked())
    expect(first?.text).toContain("Wenheyou")
    expect(first).toHaveProperty("later", [
      {
        ref: "msg:synthetic/500/2/2",
        kind: "message",
        timestamp: "2025-06-03T18:15:00.000Z",
        excerpt: "Cancelled Wenheyou, booked the rooftop at Huayuan Hotel instead",
      },
    ])
  })

  it("leaves them out with later: false", async () => {
    const [first] = await search(await booked(), { later: false })
    expect(first).toBeDefined()
    expect(first).not.toHaveProperty("later")
  })

  it("leaves them out of a quick search", async () => {
    const [first] = await search(await booked(), { quick: true })
    expect(first?.text).toContain("Wenheyou")
    expect(first).not.toHaveProperty("later")
  })
})
