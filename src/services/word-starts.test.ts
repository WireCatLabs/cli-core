import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { Message } from "../domain/models.js"
import { aloneProbeOf, probeOf, wordMatches } from "../search/word-match.js"
import { matchOf } from "../store/sqlite/crm-files.js"
import { type AccountKey, type MessageStore, openStore } from "../store/store.js"
import { searchStore } from "./messages-archive-search.js"
import { searchNotesQuery } from "./notes-search.js"
import { searchAll } from "./search-all.js"

const account: AccountKey = { provider: "telegram", account: "1" }
const live: MessageStore[] = []
afterEach(async () => {
  for (const store of live.splice(0)) await store.close()
})
const message = (id: string, text: string, day: number): Message => ({
  id,
  chatId: "7",
  senderId: "200",
  senderName: "alice",
  timestamp: `2026-10-${String(day).padStart(2, "0")}T10:00:00.000Z`,
  editedAt: null,
  text,
  outgoing: false,
  attachments: [],
  replyTo: null,
  forwardedFrom: null,
  reactions: null,
})
const open = async () => {
  const store = await openStore({
    path: join(mkdtempSync(join(tmpdir(), "word-starts-")), "store.db"),
    now: () => Date.parse("2026-11-29T10:00:00Z"),
  })
  live.push(store)
  await store.chats.saveChats(account, [
    { id: "7", title: "Chat 7", kind: "group", unreadCount: 0, lastMessageAt: null, participantsCount: null },
  ])
  return store
}
const messageTexts = async (store: MessageStore, text: string, exact = false) => {
  await store.searchIndex.upkeep()
  return (
    await searchStore(store, account, { text, limit: 10, timezone: "UTC", ...(exact ? { exact } : {}) })
  ).items.map(({ text }) => text)
}
const noteTexts = async (store: MessageStore, text: string, exact = false) => {
  await store.searchIndex.upkeep()
  return (await searchNotesQuery(store, { text, limit: 10, timezone: "UTC", ...(exact ? { exact } : {}) })).items.map(
    ({ note }) => note.text,
  )
}

describe("a word's start", () => {
  it("**finds a name from three letters, and from two when they are the whole query**, in messages and notes", async () => {
    const store = await open()
    await store.messages.saveMessages(account, "7", [message("1", "report from Anastasia", 1)], { via: "history" })
    await store.notes.addNote({ text: "call Anastasia about the tree" })

    for (const query of ["ana", "anas", "an", "Ana"]) {
      expect(await messageTexts(store, query)).toEqual(["report from Anastasia"])
      expect(await noteTexts(store, query)).toEqual(["call Anastasia about the tree"])
    }
    expect(await messageTexts(store, "an report")).toEqual([])
    expect(await noteTexts(store, "an call")).toEqual([])
  })

  it("**is no start under --exact**", async () => {
    const store = await open()
    await store.messages.saveMessages(account, "7", [message("1", "report from Anastasia", 1)], { via: "history" })
    await store.notes.addNote({ text: "call Anastasia" })

    for (const query of ["ana", "anas", "an"]) {
      expect(await messageTexts(store, query, true)).toEqual([])
      expect(await noteTexts(store, query, true)).toEqual([])
    }
  })

  it("**keeps finding a name as it is typed**, a function word included: an, and, andr", async () => {
    const store = await open()
    await store.messages.saveMessages(account, "7", [message("1", "Andrew called", 1)], { via: "history" })
    await store.notes.addNote({ text: "Andrew called" })

    for (const query of ["an", "and", "andr"]) {
      expect(await messageTexts(store, query)).toEqual(["Andrew called"])
      expect(await noteTexts(store, query)).toEqual(["Andrew called"])
    }
  })

  it("**leaves a function word whole inside a longer query**: `for` is not `format`", async () => {
    const store = await open()
    await store.messages.saveMessages(account, "7", [message("1", "the format is fine", 1)], { via: "history" })
    await store.notes.addNote({ text: "the format is fine" })

    expect(await messageTexts(store, "for fine")).toEqual([])
    expect(await noteTexts(store, "for fine")).toEqual([])
    expect(await messageTexts(store, "form fine")).toEqual(["the format is fine"])
  })

  it("**reaches search all's mail and notes**", async () => {
    const store = await open()
    const mail: AccountKey = { provider: "email", account: "owner@example.com" }
    const accountId = await store.accounts.saveAccount(mail, { name: null })
    const sent = Date.UTC(2026, 9, 5, 9)
    await store.mail.saveThread({
      accountId,
      externalId: "thread-1",
      now: sent,
      emails: [
        {
          externalId: "<1@example.com>",
          subject: "Update",
          from: { address: "team@example.com", name: "Team" },
          to: [{ address: "owner@example.com", name: null }],
          sentAt: sent,
          receivedAt: sent,
          bodyText: "Anastasia sent the invoice",
        },
      ],
    })
    await store.notes.addNote({ text: "call Anastasia" })
    await store.searchIndex.upkeep()
    const env = { WIRECAT_STATE_DIR: mkdtempSync(join(tmpdir(), "no-model-")) }

    for (const text of ["ana", "an"]) {
      const found = await searchAll(
        store,
        mail,
        { text, limit: 10, only: ["mail", "notes"], env },
        {},
        undefined,
        async () => ({
          model: "e5-small",
          ranked: [],
        }),
      )
      expect(found.items.map(({ kind }) => kind).sort()).toEqual(["mail", "note"])
    }
  })

  it("**ranks the whole word first, then the words it begins, then its other forms**, each newest first", async () => {
    const store = await open()
    await store.messages.saveMessages(
      account,
      "7",
      [message("1", "one study", 1), message("2", "a studyroom", 2), message("3", "the studies", 3)],
      { via: "history" },
    )
    await store.notes.addNote({ text: "the studies" })
    await store.notes.addNote({ text: "a studyroom" })
    await store.notes.addNote({ text: "one study" })

    expect(await messageTexts(store, "study")).toEqual(["one study", "a studyroom", "the studies"])
    expect(await noteTexts(store, "study")).toEqual(["one study", "a studyroom", "the studies"])
  })
})

describe("the in-memory and plain word indexes", () => {
  it("**begin words from three letters, and from one or two when alone**", () => {
    const anastasia = { token: "Anastasia", literal: "anastasia" }
    expect(wordMatches(probeOf("ana"), anastasia, false)).toBe(true)
    expect(wordMatches(probeOf("an"), anastasia, false)).toBe(false)
    expect(wordMatches(aloneProbeOf("an"), anastasia, false)).toBe(true)
    expect(wordMatches(probeOf("ana"), anastasia, true)).toBe(false)
    expect(matchOf(["an"], false, false)).toBe('"an"*')
    expect(matchOf(["for", "an", "ana"], false, false)).toBe('"for" AND "an" AND "ana"*')
    expect(matchOf(["ana"], false, true)).toBe('"ana"')
  })
})
