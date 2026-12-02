import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { Message } from "../domain/models.js"
import { type AccountKey, type MessageStore, openStore } from "../store/store.js"
import { searchStore } from "./messages-archive-search.js"

const account: AccountKey = { provider: "telegram", account: "100" }
const live: MessageStore[] = []
afterEach(async () => {
  for (const store of live.splice(0)) await store.close()
})

const message = (id: string, chatId: string, text: string, sender: [string, string], at: string): Message => ({
  id,
  chatId,
  senderId: sender[0],
  senderName: sender[1],
  timestamp: new Date(at).toISOString(),
  editedAt: null,
  text,
  outgoing: false,
  attachments: [],
  replyTo: null,
  forwardedFrom: null,
  reactions: null,
})

const LIZA: [string, string] = ["201", "Елизавета Громова"]
const OLGA: [string, string] = ["202", "Ольга Титова"]

/**
 * 1: the answer, whose topic is only in its chat's title and its December date. 2: the topic in its own words, in
 * another chat, in January. 3: Olga's, in January. 4: the answer's chat, no query word of its own.
 */
const seeded = async () => {
  const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "context-")), "messages.db") })
  live.push(store)
  const chat = (id: string, title: string) => ({
    id,
    title,
    kind: "group" as const,
    unreadCount: 0,
    lastMessageAt: null,
    participantsCount: null,
  })
  await store.chats.saveChats(account, [chat("1", "Выплаты авторам"), chat("2", "Бухгалтерия"), chat("3", "Склад")])
  await store.messages.saveMessages(
    account,
    "1",
    [
      message("1", "1", "Итоговый реестр уйдёт в банк в 9:40", LIZA, "2025-12-25T14:02:00Z"),
      message("4", "1", "Спасибо, принято", LIZA, "2025-12-25T14:05:00Z"),
    ],
    { via: "history" },
  )
  await store.messages.saveMessages(
    account,
    "2",
    [message("2", "2", "Реестр выплат авторам отправим в банк", LIZA, "2026-01-20T10:00:00Z")],
    { via: "history" },
  )
  await store.messages.saveMessages(
    account,
    "3",
    [message("3", "3", "Реестр остатков сверила", OLGA, "2026-01-21T10:00:00Z")],
    { via: "history" },
  )
  await store.searchIndex.upkeep()
  return store
}

const ids = (store: MessageStore, text: string, extra: object = {}) =>
  searchStore(store, account, { text, limit: 20, timezone: "UTC", ...extra }).then(({ items }) =>
    items.map(({ id }) => id),
  )

describe("a message is found by where it was said, who said it and when", () => {
  it("**matches a word in its chat's title**, after the messages that hold every word themselves", async () => {
    const store = await seeded()

    expect(await ids(store, "реестр выплат авторам")).toEqual(["2", "1"])
  })

  it("**needs a word of its own**: a chat's title alone finds none of its messages", async () => {
    const store = await seeded()

    expect(await ids(store, "выплаты авторам")).toEqual(["2"])
  })

  it("**matches a word in the sender's name**, in another form of it", async () => {
    const store = await seeded()

    expect(await ids(store, "реестр Ольги")).toEqual(["3"])
  })

  it("**matches a month by the message's local date**, in any form of the month's name", async () => {
    const store = await seeded()

    expect(await ids(store, "декабрьский реестр")).toEqual(["1"])
    expect(await ids(store, "реестр январь")).toEqual(["3", "2"])
  })

  it("**ranks a question's answer by its chat and day**, below its own words' weight", async () => {
    const store = await seeded()

    const found = await ids(store, "Во сколько уходит в банк итоговый декабрьский реестр выплат авторам?", {
      discover: true,
    })

    expect(found[0]).toBe("1")
  })

  it("leaves an exact search to the text alone", async () => {
    const store = await seeded()

    expect(await ids(store, "реестр выплат авторам", { exact: true })).toEqual(["2"])
  })
})
