import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { describe, expect, it, vi } from "vitest"
import type { Chat } from "../domain/models.js"
import type { ContactFilter } from "./sqlite/identities.js"
import { type AccountKey, openStore } from "./store.js"

const fresh = () => join(mkdtempSync(join(tmpdir(), "contacts-")), "messages.db")
const OWNER: AccountKey = { provider: "max", account: "1" }
const OTHER: AccountKey = { provider: "max", account: "2" }

const chat = (id: string, kind: Chat["kind"], lastMessageAt: string | null): Chat => ({
  id,
  title: null,
  kind,
  unreadCount: 0,
  lastMessageAt,
  participantsCount: null,
})

/** Vera and Anna each have a dialog with the owner; Boris is only in a group. */
const seeded = async (path = fresh()) => {
  const store = await openStore({ path })
  await store.people.savePeople(OWNER, [
    { id: "1", name: "Owner" },
    { id: "7", name: "Vera", description: "València" },
    { id: "8", name: "Anna", username: "anna_k" },
    { id: "9", name: "Boris" },
  ])
  await store.chats.saveChats(OWNER, [
    chat("d7", "dialog", "2026-09-01T00:00:00.000Z"),
    chat("d8", "dialog", "2026-09-20T00:00:00.000Z"),
    chat("-1", "group", "2026-09-29T00:00:00.000Z"),
  ])
  await store.roster.saveMembers(OWNER, "d7", ["1", "7"])
  await store.roster.saveMembers(OWNER, "d8", ["1", "8"])
  await store.roster.saveMembers(OWNER, "-1", ["1", "7", "8", "9"])
  return store
}

const ids = (page: { items: { id: string }[] }) => page.items.map(({ id }) => id)

describe("contacts", () => {
  it("**are the people in the account's one-to-one chats**, never the account itself", async () => {
    const store = await seeded()

    expect(ids(await store.people.contacts(OWNER, { order: "name", limit: 10 }))).toEqual(["8", "7"])
    expect(await store.people.countContacts(OWNER)).toBe(2)
    expect((await store.people.contacts(OWNER, { order: "name", limit: 10 })).items[1]).toEqual({
      id: "7",
      name: "Vera",
      username: null,
      description: "València",
      lastMessagedAt: null,
    })
    await store.close()
  })

  it("**order by the newest one-to-one message** once recency is worked out, then by name", async () => {
    const store = await seeded()
    await store.people.savePeople(OWNER, [{ id: "10", name: "Zoya" }])
    await store.chats.saveChats(OWNER, [chat("d10", "dialog", null)])
    await store.roster.saveMembers(OWNER, "d10", ["1", "10"])
    await store.people.refreshRecency(OWNER)

    const page = await store.people.contacts(OWNER, { order: "recent", limit: 10 })
    expect(ids(page)).toEqual(["8", "7", "10"])
    expect(page.items[0]?.lastMessagedAt).toBe("2026-09-20T00:00:00.000Z")
    expect(ids(await store.people.contacts(OWNER, { order: "recent", limit: 1, offset: 1 }))).toEqual(["7"])
    expect((await store.people.contacts(OWNER, { order: "recent", limit: 2 })).hasMore).toBe(true)
    await store.close()
  })

  it("find three letters of a name or username anywhere, and refuse an empty search", async () => {
    const store = await seeded()

    expect(ids(await store.people.contacts(OWNER, { order: "name", query: "ver", limit: 10 }))).toEqual(["7"])
    expect(ids(await store.people.contacts(OWNER, { order: "name", query: "a_k", limit: 10 }))).toEqual(["8"])
    expect(await store.people.countContacts(OWNER, { query: "bor" })).toBe(0)
    await expect(store.people.contacts(OWNER, { order: "name", query: " ", limit: 10 })).rejects.toMatchObject({
      code: "validation_error",
    })
    await store.close()
  })

  it("**find one or two letters at the start of a word** of the name, username or alias, in any case", async () => {
    const store = await seeded()
    await store.people.savePeople(OWNER, [
      { id: "7", name: "Иван Андреев" },
      { id: "8", name: "Светлана", username: "sveta_k" },
    ])

    expect(ids(await store.people.contacts(OWNER, { order: "name", query: "ан", limit: 10 }))).toEqual(["7"])
    expect(ids(await store.people.contacts(OWNER, { order: "name", query: "АН", limit: 10 }))).toEqual(["7"])
    expect(ids(await store.people.contacts(OWNER, { order: "name", query: "k", limit: 10 }))).toEqual(["8"])
    expect(await store.people.countContacts(OWNER, { query: "с" })).toBe(1)
    expect(await store.people.countContacts(OWNER, { query: "bo" })).toBe(0)
    await store.people.setContactAlias(OWNER, "7", "Mama")
    expect(ids(await store.people.contacts(OWNER, { order: "name", query: "ma", limit: 10 }))).toEqual(["7"])
    await store.close()
  })

  it("find a name with ё by е, and with е by ё", async () => {
    const store = await seeded()
    await store.people.savePeople(OWNER, [{ id: "8", name: "Пётр Ёлкин" }])

    expect(ids(await store.people.contacts(OWNER, { order: "name", query: "елкин", limit: 10 }))).toEqual(["8"])
    await store.people.savePeople(OWNER, [{ id: "8", name: "Петр Елкин" }])
    expect(ids(await store.people.contacts(OWNER, { order: "name", query: "ЁЛКИН", limit: 10 }))).toEqual(["8"])
    await store.close()
  })

  it("**find people by a part of their address or phone**, the phone by its digits", async () => {
    const store = await seeded()
    await store.people.savePeople(OWNER, [
      { id: "7", name: "Vera", phone: "+34 600 11 22 33" },
      { id: "8", name: "Anna", email: "Anna.K@Example.com" },
    ])
    const page = { order: "name" as const, limit: 10 }
    expect(ids(await store.people.contacts(OWNER, { ...page, phone: "+34600" }))).toEqual(["7"])
    expect(ids(await store.people.contacts(OWNER, { ...page, phone: "600-11" }))).toEqual(["7"])
    expect(ids(await store.people.contacts(OWNER, { ...page, email: "example.com" }))).toEqual(["8"])
    await expect(store.people.contacts(OWNER, { ...page, phone: "abc" })).rejects.toThrow("phone: takes digits")
    await store.close()
  })

  it("**find people by text in the owner's private notes**, Latin letters in any case", async () => {
    const store = await seeded()
    await store.people.addContactNote(OWNER, "7", "Met at the Valencia meetup")
    await store.people.addContactNote(OWNER, "8", "Книжный клуб по средам")
    const gone = await store.people.addContactNote(OWNER, "8", "valencia, once")
    await store.people.removeContactNote(OWNER, "8", gone.id)
    const found = async (notes: string) => ids(await store.people.contacts(OWNER, { order: "name", notes, limit: 10 }))

    expect(await found("VALENCIA")).toEqual(["7"])
    expect(await found("valencia meetup")).toEqual(["7"])
    expect(await found("клуб")).toEqual(["8"])
    expect(await found("")).toEqual(["8", "7"])
    expect(await store.people.countContacts(OWNER, { notes: "valencia", query: "ann" })).toBe(0)
    await store.close()
  })

  it("keep a description a later, shorter record does not know", async () => {
    const store = await seeded()
    await store.people.savePeople(OWNER, [{ id: "7", name: "Vera P." }])

    expect((await store.people.contacts(OWNER, { order: "name", query: "vera", limit: 1 })).items[0]).toMatchObject({
      name: "Vera P.",
      description: "València",
    })
    await store.close()
  })

  it("belong to one account", async () => {
    const store = await seeded()

    expect(await store.people.contacts(OTHER, { order: "name", limit: 10 })).toEqual({ items: [], hasMore: false })
    expect(await store.people.countContacts(OTHER)).toBe(0)
    await store.people.refreshRecency(OTHER)
    await store.close()
  })

  it("**include the partner of a dialog that records no members**, named by their id as Telegram names it", async () => {
    const telegram: AccountKey = { provider: "telegram", account: "1" }
    const path = fresh()
    const store = await openStore({ path })
    await store.people.savePeople(telegram, [
      { id: "1", name: "Owner" },
      { id: "7", name: "Vera" },
      { id: "8", name: "Anna" },
      { id: "9", name: "Boris" },
    ])
    await store.chats.saveChats(telegram, [
      chat("7", "dialog", "2026-09-01T00:00:00.000Z"),
      chat("8", "dialog", "2026-09-20T00:00:00.000Z"),
      chat("-1", "group", "2026-09-29T00:00:00.000Z"),
    ])
    await store.roster.saveMembers(telegram, "-1", ["1", "9"])

    const page = await store.people.contacts(telegram, { order: "recent", limit: 10 })
    expect(ids(page)).toEqual(["8", "7"])
    expect(page.items[0]?.lastMessagedAt).toBe("2026-09-20T00:00:00.000Z")
    expect(ids(await store.people.contacts(telegram, { order: "name", query: "ver", limit: 10 }))).toEqual(["7"])
    await store.people.refreshRecency(telegram)
    const database = new DatabaseSync(path, { readOnly: true })
    try {
      const stored = database
        .prepare(
          "SELECT i.external_id AS id, ai.last_messaged_at AS at FROM account_identities ai " +
            "JOIN identities i ON i.id = ai.identity_id ORDER BY i.external_id",
        )
        .all()
        .map(({ id, at }) => [id, at])
      expect(stored).toEqual([
        ["1", null],
        ["7", Date.parse("2026-09-01T00:00:00.000Z")],
        ["8", Date.parse("2026-09-20T00:00:00.000Z")],
        ["9", null],
      ])
    } finally {
      database.close()
    }

    // A dialog whose members are recorded answers for itself: its id is not taken for a person.
    await store.roster.saveMembers(telegram, "7", ["1", "8"])
    expect(ids(await store.people.contacts(telegram, { order: "name", limit: 10 }))).toEqual(["8"])
    await store.close()
  })

  it("keep bots, service accounts and organizations, each found by its kind", async () => {
    const telegram: AccountKey = { provider: "telegram", account: "1" }
    const store = await openStore({ path: fresh() })
    await store.people.savePeople(telegram, [
      { id: "1", name: "Owner" },
      { id: "7", name: "Vera" },
      { id: "93372553", name: "BotFather", isBot: true },
      { id: "50", name: "Weather" },
      { id: "777000", name: "Telegram" },
      { id: "60", name: "CZECH AIRLINES" },
      { id: "70", name: "Уведомления Госуслуг" },
    ])
    await store.chats.saveChats(telegram, [
      chat("7", "dialog", "2026-09-06T00:00:00.000Z"),
      chat("93372553", "dialog", "2026-09-05T00:00:00.000Z"),
      { ...chat("50", "dialog", "2026-09-04T00:00:00.000Z"), providerMetadata: { isBot: true } },
      { ...chat("777000", "dialog", "2026-09-03T00:00:00.000Z"), providerMetadata: { peerKind: "service" } },
      chat("60", "dialog", "2026-09-02T00:00:00.000Z"),
      chat("70", "dialog", "2026-09-01T00:00:00.000Z"),
    ])
    const listed = async (filter: ContactFilter) =>
      ids(await store.people.contacts(telegram, { order: "recent", limit: 10, ...filter }))

    expect(await listed({})).toEqual(["7", "93372553", "50", "777000", "60", "70"])
    expect(await listed({ kind: "person" })).toEqual(["7"])
    // "70" has no mark: the people list's `automated` (its name) makes it a bot.
    expect(await listed({ kind: "bot" })).toEqual(["93372553", "50", "70"])
    expect(await listed({ kind: "service" })).toEqual(["777000"])
    expect(await listed({ kind: "organization" })).toEqual(["60"])
    expect(await listed({ notKinds: ["person"] })).toEqual(["93372553", "50", "777000", "60", "70"])
    expect(await store.people.countContacts(telegram, { query: "father", kind: "person" })).toBe(0)
    await store.close()
  })

  it("look a contact's private chat up through their own memberships, not every chat of the account", async () => {
    const path = fresh()
    const store = await seeded(path)
    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare")
    await store.people.contacts(OWNER, { order: "recent", query: "vera", kind: "person", limit: 10 })
    const [query] = prepare.mock.calls.map(([sql]) => sql).filter((sql) => sql.includes("CROSS JOIN"))
    prepare.mockRestore()
    const database = new DatabaseSync(path, { readOnly: true })
    try {
      const plan = database
        .prepare(`EXPLAIN QUERY PLAN ${query}`)
        .all()
        .map((row) => String(row.detail))
      expect(plan).toContain("SEARCH chat_members USING INDEX chat_members_by_identity_id (identity_id=?)")
      expect(plan.filter((step) => step.includes("aliases_by_account_id"))).toEqual([])
    } finally {
      database.close()
    }
    await store.close()
  })
})
