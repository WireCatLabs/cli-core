import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import type { Message } from "../domain/models.js"
import { openCache } from "./open.js"
import { type AccountKey, openStore } from "./store.js"

const fresh = () => join(mkdtempSync(join(tmpdir(), "deletion-")), "messages.db")
const OWNER: AccountKey = { provider: "max", account: "1" }
const OTHER: AccountKey = { provider: "max", account: "2" }

const message = (id: string, text: string): Message => ({
  id,
  chatId: "-1",
  senderId: "7",
  senderName: "Ana",
  timestamp: "2026-09-30T10:00:00.000Z",
  editedAt: null,
  text,
  outgoing: false,
  attachments: [],
  replyTo: null,
  forwardedFrom: null,
  reactions: null,
})

const raw = async (path: string, sql: string) => {
  const database = await openCache(path)
  try {
    return database
      .prepare(sql)
      .all()
      .map((row) => ({ ...row }))
  } finally {
    database.close()
  }
}

describe("deleting a message (NEED-393 A)", () => {
  it("**leaves no text behind** — not in the row, the search copy, the edit history or the transcript", async () => {
    const path = fresh()
    const store = await openStore({ path })
    await store.messages.saveMessages(OWNER, "-1", [message("42", "first secret")], { via: "history" })
    await store.messages.saveMessages(OWNER, "-1", [message("42", "edited secret")], { via: "update" })
    await store.messages.keepTranscript(OWNER, "-1", "42", "spoken secret", "telegram")

    expect(await store.messages.markDeleted(OWNER, ["42"], { chatId: "-1" })).toBe(1)

    expect(await raw(path, "SELECT text, normalized_text, deleted_at IS NOT NULL AS gone FROM messages")).toEqual([
      { text: "", normalized_text: null, gone: 1 },
    ])
    expect(await raw(path, "SELECT count(*) AS n FROM message_revisions")).toEqual([{ n: 0 }])
    expect(await store.messages.transcript(OWNER, "-1", "42")).toBeUndefined()
    expect((await store.messages.search("secret", { limit: 5 })).items).toEqual([])
    expect(await store.messages.message(OWNER, "42", { chatId: "-1" })).toBeUndefined()
    expect(await store.messages.countMessages(OWNER, "-1")).toBe(0)
    await store.close()
  })

  it("**a copy fetched before the deletion does not bring it back**; one fetched after it does", async () => {
    let clock = 1_000
    const path = fresh()
    const store = await openStore({ path, now: () => clock })
    await store.messages.saveMessages(OWNER, "-1", [message("42", "secret")], { via: "history" })
    clock = 2_000
    await store.messages.markDeleted(OWNER, ["42"], { chatId: "-1" })

    await store.messages.saveMessages(OWNER, "-1", [message("42", "secret")], { via: "history" })
    await store.messages.saveMessages(OWNER, "-1", [message("42", "secret")], { via: "history", seenAt: 1_500 })
    expect(await raw(path, "SELECT text, deleted_at IS NOT NULL AS gone FROM messages")).toEqual([
      { text: "", gone: 1 },
    ])
    expect(await raw(path, "SELECT count(*) AS n FROM message_revisions")).toEqual([{ n: 0 }])

    await store.messages.saveMessages(OWNER, "-1", [message("42", "still there")], { via: "history", seenAt: 3_000 })
    expect((await store.messages.message(OWNER, "42", { chatId: "-1" }))?.text).toBe("still there")
    expect(await raw(path, "SELECT count(*) AS n FROM message_revisions")).toEqual([{ n: 0 }])
    expect((await store.messages.search("still", { limit: 5 })).items.map(({ id }) => id)).toEqual(["42"])
    await store.close()
  })
})

describe("a deletion that arrives before its message", () => {
  const deletedFirst = async () => {
    let clock = 2_000
    const path = fresh()
    const store = await openStore({ path, now: () => clock })
    const deleted = await store.messages.markDeleted(OWNER, ["42"], { chatId: "-1" })
    clock = 4_000
    return { path, store, deleted }
  }

  it("**keeps a pushed or replayed copy out**, and counts, search and unread never see it", async () => {
    const { path, store, deleted } = await deletedFirst()
    expect(deleted).toBe(0)
    await store.chats.saveChats(OWNER, [
      { id: "-1", title: "Valencia", kind: "group", unreadCount: 3, lastMessageAt: null, participantsCount: null },
    ])

    for (const seenAt of [undefined, 0, 1_500])
      await store.messages.saveMessages(OWNER, "-1", [message("42", "secret")], {
        via: "update",
        countUnread: true,
        ...(seenAt === undefined ? {} : { seenAt }),
      })

    expect(await raw(path, "SELECT text, deleted_at FROM messages")).toEqual([{ text: "", deleted_at: 2_000 }])
    expect((await store.messages.messages(OWNER, "-1", { limit: 5 })).items).toEqual([])
    expect(await store.messages.countMessages(OWNER, "-1")).toBe(0)
    expect((await store.messages.search("secret", { limit: 5 })).items).toEqual([])
    expect(await raw(path, "SELECT message_count, unread_count FROM chats")).toEqual([
      { message_count: 0, unread_count: 3 },
    ])
    await store.close()
  })

  it("is lifted by a read made after it, which brings the message's own time and text", async () => {
    const { path, store } = await deletedFirst()
    await store.messages.saveMessages(OWNER, "-1", [message("42", "still there")], { via: "history", seenAt: 3_000 })

    expect(await store.messages.message(OWNER, "42", { chatId: "-1" })).toMatchObject({
      text: "still there",
      senderName: "Ana",
      timestamp: "2026-09-30T10:00:00.000Z",
      outgoing: false,
    })
    expect(await raw(path, "SELECT message_count FROM chats")).toEqual([{ message_count: 1 }])
    expect((await store.messages.search("still", { limit: 5 })).items.map(({ id }) => id)).toEqual(["42"])
    await store.close()
  })

  it("moves neither the oldest nor the newest message, and `changes` names it as deleted", async () => {
    const { store } = await deletedFirst()
    await store.messages.saveMessages(OWNER, "-1", [message("41", "hola")], { via: "history" })

    expect(await store.chats.chatStats(OWNER, "-1")).toMatchObject([
      { messages: 1, oldestAt: "2026-09-30T10:00:00.000Z", newestAt: "2026-09-30T10:00:00.000Z" },
    ])
    expect(await store.messages.changes(OWNER, "-1", new Date(1_000).toISOString())).toMatchObject({
      messages: [{ id: "41" }],
      deleted: ["42"],
    })
    await store.close()
  })

  it("is no place to page from: its send time is not known", async () => {
    const { store } = await deletedFirst()
    await store.messages.saveMessages(OWNER, "-1", [message("41", "hola")], { via: "history" })

    for (const window of [{ before: "42" }, { after: { id: "42" } }])
      await expect(store.messages.messages(OWNER, "-1", { limit: 5, ...window })).rejects.toThrow(
        /not in the local copy/,
      )
    await store.close()
  })

  it("drops the transcript, votes and reactions that came before it", async () => {
    const path = fresh()
    const store = await openStore({ path })
    const person = { id: "7", name: "Ana", username: null }
    await store.messages.keepTranscript(OWNER, "-1", "42", "spoken secret", "telegram")
    await store.messages.saveVote(OWNER, "-1", "42", { person, answers: ["0"], votedAt: "2026-09-30T10:00:00.000Z" })
    await store.messages.saveReaction(OWNER, "-1", "42", {
      person,
      own: false,
      reaction: "👍",
      reactedAt: "2026-09-30T10:00:00.000Z",
    })

    await store.messages.markDeleted(OWNER, ["42"], { chatId: "-1" })

    expect(await store.messages.transcript(OWNER, "-1", "42")).toBeUndefined()
    expect(await store.messages.pollVotes(OWNER, "-1", "42")).toEqual([])
    expect(await store.messages.reactors(OWNER, "-1", "42")).toEqual([])
    await store.close()
  })

  it("still holds after its chat is re-keyed into one that has the message", async () => {
    const { store } = await deletedFirst()
    await store.messages.saveMessages(OWNER, "-2", [{ ...message("42", "secret"), chatId: "-2" }], { via: "history" })

    await store.chats.rekeyChat(OWNER, "-1", "-2")

    expect((await store.messages.messages(OWNER, "-2", { limit: 5 })).items).toEqual([])
    expect((await store.messages.search("secret", { limit: 5 })).items).toEqual([])
    await store.close()
  })

  it("without a chat id is left alone: nothing says which chat it belongs to", async () => {
    const path = fresh()
    const store = await openStore({ path })
    expect(await store.messages.markDeleted(OWNER, ["42"], { among: () => true })).toBe(0)
    expect(await raw(path, "SELECT id FROM messages")).toEqual([])
    await store.close()
  })
})

describe("purging an account", () => {
  it("**removes everything it held and leaves the other account whole**", async () => {
    const path = fresh()
    const store = await openStore({ path })
    for (const key of [OWNER, OTHER]) {
      await store.chats.saveChats(key, [
        { id: "-1", title: "Valencia", kind: "group", unreadCount: 0, lastMessageAt: null, participantsCount: null },
      ])
      await store.messages.saveMessages(key, "-1", [message("42", "hola"), message("43", "adiós")], { via: "history" })
      await store.messages.saveMessages(key, "-1", [message("42", "hola, editado")], { via: "update" })
      await store.roster.saveMembers(key, "-1", ["7", "8"])
      await store.sync.setSyncState(key, "login.marker", "5")
      await store.sync.claim(key, "-1", "newest", "a", 60_000)
      await store.messages.keepTranscript(key, "-1", "43", "dicho", "telegram")
      await store.sync.markRange(key, "-1", 42, 43)
    }

    await store.accounts.purge(OWNER)

    expect((await store.chats.chats(OWNER, {})).items).toEqual([])
    expect(await store.roster.members(OWNER, "-1")).toEqual([])
    expect(await store.sync.syncState(OWNER, "login.marker")).toBeUndefined()
    expect(await store.messages.transcript(OWNER, "-1", "43")).toBeUndefined()
    expect((await store.people.people("max", { account: "1" })).all()).toEqual([])
    expect(await store.sync.claim(OWNER, "-1", "newest", "b", 60_000)).toBe(true)

    expect((await store.messages.messages(OTHER, "-1", { limit: 5 })).items.map(({ id }) => id)).toEqual(["42", "43"])
    expect(await store.roster.members(OTHER, "-1")).toHaveLength(2)
    expect(await store.messages.transcript(OTHER, "-1", "43")).toMatchObject({ text: "dicho" })
    expect((await store.messages.search("hola", { limit: 5 })).items).toHaveLength(1)
    expect(await raw(path, "INSERT INTO messages_fts (messages_fts) VALUES ('integrity-check')")).toEqual([])
    await store.close()
  })
})
