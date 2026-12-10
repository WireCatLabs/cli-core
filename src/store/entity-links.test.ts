import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it } from "vitest"
import type { Chat, Message } from "../domain/models.js"
import { peopleNamed } from "../services/search-all-person.js"
import { type AccountKey, type MessageStore, openStore } from "./store.js"

const live: MessageStore[] = []
afterEach(async () => {
  for (const store of live.splice(0)) await store.close()
})

const open = async () => {
  const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "entity-links-")), "store.db") })
  live.push(store)
  return store
}

const AT = "2026-11-01T10:00:00.000Z"

const dialog = (id: string, partnerId?: string): Chat => ({
  id,
  title: null,
  kind: "dialog",
  unreadCount: 0,
  lastMessageAt: AT,
  participantsCount: null,
  ...(partnerId === undefined ? {} : { partnerId }),
})

const message = (chatId: string, id: string, senderId: string, outgoing: boolean): Message => ({
  id,
  chatId,
  senderId,
  senderName: null,
  timestamp: AT,
  editedAt: null,
  text: `synthetic ${id}`,
  outgoing,
  attachments: [],
  replyTo: null,
  forwardedFrom: null,
  reactions: null,
})

const ids = (page: { items: { id: string }[] }) => page.items.map(({ id }) => id)

const MAX: AccountKey = { provider: "max", account: "1000" }
const SLACK: AccountKey = { provider: "slack", account: "T1:U1" }

describe("a dialog whose id is not its partner's", () => {
  it("**finds MAX's partner** after a sync saves the dialog with its partner", async () => {
    const store = await open()
    await store.people.savePeople(MAX, [
      { id: "1000", name: "Owner Self" },
      { id: "2000", name: "Vera Petrova" },
    ])
    await store.sync.applyDelta(MAX, { chats: [dialog("222", "2000")] })
    await store.messages.saveMessages(MAX, "222", [message("222", "1", "1000", true)], { via: "history" })

    expect(ids(await store.people.contacts(MAX, { order: "name", limit: 10 }))).toEqual(["2000"])
    expect((await store.chats.chatsWith(MAX, "2000")).map(({ id }) => id)).toEqual(["222"])
    expect((await peopleNamed(store, [MAX], "what did Vera say")).map(({ id, chatId }) => [id, chatId])).toEqual([
      ["2000", "222"],
    ])
  })

  it("**gives a partner saved before their profile no nameless past name**", async () => {
    const store = await open()
    await store.chats.saveChats(MAX, [dialog("222", "2000")])
    await store.people.savePeople(MAX, [{ id: "2000", name: "Vera Petrova" }])

    expect((await store.people.personNames(MAX, "2000")).map(({ name }) => name)).toEqual(["Vera Petrova"])
  })

  it("**finds Slack's partner** after a sync, and after an import, never the owner", async () => {
    const store = await open()
    await store.people.savePeople(SLACK, [
      { id: "U1", name: "Owner Self" },
      { id: "U2", name: "Vera Petrova" },
    ])
    await store.chats.saveChats(SLACK, [dialog("D1", "U2")])
    await store.messages.saveMessages(SLACK, "D1", [message("D1", "1", "U2", false), message("D1", "2", "U1", true)], {
      via: "history",
    })

    expect(ids(await store.people.contacts(SLACK, { order: "name", limit: 10 }))).toEqual(["U2"])
    expect((await peopleNamed(store, [SLACK], "what did Vera say")).map(({ id }) => id)).toEqual(["U2"])
    expect(await peopleNamed(store, [SLACK], "what did Owner Self say")).toEqual([])
  })

  it("**replaces the owner an older import put among the members**, and keeps a save without a partner as it was", async () => {
    const store = await open()
    await store.people.savePeople(SLACK, [
      { id: "U1", name: "Owner Self" },
      { id: "U2", name: "Vera Petrova" },
    ])
    await store.chats.saveChats(SLACK, [dialog("D1")])
    await store.roster.saveMembers(SLACK, "D1", ["U1", "U2"])
    await store.messages.saveMessages(SLACK, "D1", [message("D1", "1", "U1", true)], { via: "import" })

    expect(ids(await store.people.contacts(SLACK, { order: "name", limit: 10 }))).toEqual(["U2"])
    expect(await peopleNamed(store, [SLACK], "what did Owner Self say")).toEqual([])

    await store.chats.saveChats(SLACK, [dialog("D1", "U2")])
    expect((await store.roster.members(SLACK, "D1")).map(({ id }) => id)).toEqual(["U2"])
    await store.chats.saveChats(SLACK, [dialog("D1")])
    expect((await store.roster.members(SLACK, "D1")).map(({ id }) => id)).toEqual(["U2"])
  })

  it("**leaves out an identity on the owner's person**, though the account's id is another", async () => {
    const store = await open()
    await store.people.savePeople(SLACK, [
      { id: "U1", name: "Owner Self" },
      { id: "U2", name: "Vera Petrova" },
    ])
    await store.chats.saveChats(SLACK, [dialog("D1"), dialog("D2")])
    await store.roster.saveMembers(SLACK, "D1", ["U1"])
    await store.roster.saveMembers(SLACK, "D2", ["U2"])
    await store.people.linkToOwner({ provider: "slack", id: "U1" })

    expect(ids(await store.people.contacts(SLACK, { order: "name", limit: 10 }))).toEqual(["U2"])
  })

  it("**never records the owner as the partner** of a dialog with oneself", async () => {
    const store = await open()
    await store.people.savePeople(SLACK, [{ id: "U1", name: "Owner Self" }])
    await store.chats.saveChats(SLACK, [dialog("D9", "U1")])

    expect(await store.roster.members(SLACK, "D9")).toEqual([])
    expect(ids(await store.people.contacts(SLACK, { order: "name", limit: 10 }))).toEqual([])
  })
})

describe("a Telegram partner the owner only wrote to", () => {
  const TG: AccountKey = { provider: "telegram", account: "100" }

  it("**is tied by the chat**, read before the dialog came and again after", async () => {
    const store = await open()
    await store.people.savePeople(TG, [
      { id: "100", name: "Owner" },
      { id: "300", name: "Vera Petrova" },
    ])
    const person = await store.people.personOf({ provider: "telegram", id: "300" })
    const key = `person:${person?.uid}`
    expect((await store.people.ties([key]))[key] ?? []).toEqual([])
    const before = await store.people.counts()

    await store.chats.saveChats(TG, [dialog("300")])
    await store.messages.saveMessages(TG, "300", [message("300", "1", "100", true)], { via: "history" })

    expect((await store.people.ties([key]))[key]).toEqual(["chat"])
    const after = await store.people.counts()
    expect(after.stranger).toBe(before.stranger - 1)
  })

  it("**is tied once a chat first saved of unknown kind turns out a dialog**", async () => {
    const store = await open()
    await store.people.savePeople(TG, [{ id: "300", name: "Vera Petrova" }])
    await store.chats.saveChats(TG, [{ ...dialog("300"), kind: "unknown" }])
    const before = await store.people.counts()

    await store.chats.saveChats(TG, [dialog("300")])

    expect((await store.people.counts()).stranger).toBe(before.stranger - 1)
  })
})

describe("a tracker user matched to a person by address", () => {
  it("**matches whatever the letter case the tracker sent**", async () => {
    const store = await open()
    const tg: AccountKey = { provider: "telegram", account: "100" }
    await store.people.savePeople(tg, [{ id: "300", name: "Ada Lovelace", email: "ada@example.test" }])
    const tracker: AccountKey = { provider: "fake-tracker", account: "a" }
    await store.tracker.save(
      tracker,
      "user",
      [{ externalId: "u1", name: "Ada", email: " Ada@Example.TEST " }],
      Date.parse(AT),
    )

    expect((await store.tracker.people(tracker, ["u1"])).map(({ user, name }) => [user, name])).toEqual([
      ["u1", "Ada Lovelace"],
    ])
  })
})

describe("a CRM company with a website", () => {
  it("**becomes one organization with the company mail found at its domain**", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "entity-links-")), "store.db")
    const store = await openStore({ path })
    live.push(store)
    const mail: AccountKey = { provider: "email", account: "me@example.test" }
    await store.accounts.saveAccount(mail, { name: null })
    await store.people.savePeople(mail, [
      { id: "info@acme-example.com", name: "Acme Support" },
      { id: "noreply@acme-example.com", name: "Acme" },
    ])
    await store.people.list({ limit: 100, kind: "all" })
    await store.crm.saveOrganizations({ provider: "example-crm", account: "w1" }, [
      { externalId: "c1", name: "Acme Example Ltd", website: "acme-example.com" },
    ])

    expect((await store.knowledge.matchOrganizations()).merged).toEqual([
      expect.objectContaining({ method: "domain", reason: "both hold acme-example.com" }),
    ])
    const database = new DatabaseSync(path, { readOnly: true })
    try {
      expect(database.prepare("SELECT count(*) AS n FROM organizations WHERE deleted_at IS NULL").get()?.n).toBe(1)
    } finally {
      database.close()
    }
  })
})

describe("a calendar's participants", () => {
  it("**are seen by the calendar's account**, as mail's correspondents are", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "entity-links-")), "store.db")
    const store = await openStore({ path })
    live.push(store)
    const accountId = await store.accounts.saveAccount({ provider: "google-calendar", account: "c1" }, { name: null })
    const calendar = {
      title: "Work",
      timezone: "UTC",
      accessRole: "owner" as const,
      primary: false,
      syncByDefault: true,
    }
    const [work, team] = await store.calendar.saveCalendars(
      accountId,
      [
        { ...calendar, externalId: "work" },
        { ...calendar, externalId: "team" },
      ],
      1,
    )
    for (const one of [work, team])
      await store.calendar.saveEntries(
        one?.id as number,
        [
          {
            externalId: "e1",
            kind: "single",
            status: "confirmed",
            title: "Synthetic review",
            startsAt: Date.parse(AT),
            endsAt: Date.parse(AT) + 3_600_000,
            organizer: { email: "lead@example.test", name: "Lead" },
            participants: [
              { email: "Ada@Example.test", name: "Ada" },
              { email: "me@example.test", name: "Me", self: true },
              { email: "room-1@resource.example.test", name: "Room", resource: true },
            ],
          },
        ],
        2,
      )
    const seen = () => {
      const database = new DatabaseSync(path, { readOnly: true })
      try {
        return database
          .prepare(
            "SELECT i.external_id AS id FROM account_identities ai JOIN identities i ON i.id = ai.identity_id " +
              "WHERE ai.account_id = ? ORDER BY i.external_id",
          )
          .all(accountId)
          .map(({ id }) => id)
      } finally {
        database.close()
      }
    }

    expect(seen()).toEqual(["ada@example.test", "lead@example.test"])
    await store.calendar.forgetCalendar(work?.id as number, 3)
    expect(seen()).toEqual(["ada@example.test", "lead@example.test"])
    await store.calendar.forgetCalendar(team?.id as number, 4)
    expect(seen()).toEqual([])
  })

  it("**name a mailbox once** when its calendar has the same name, so a reader takes its mail once", async () => {
    const store = await open()
    const mailbox = await store.accounts.saveAccount({ provider: "email", account: "me@example.test" }, { name: null })
    const calendarAccount = await store.accounts.saveAccount(
      { provider: "google-calendar", account: "me@example.test" },
      { name: null },
    )
    await store.mail.saveThread({
      accountId: mailbox,
      externalId: "thread-1",
      now: Date.parse(AT),
      emails: [
        {
          externalId: "<one@example.test>",
          subject: "Numbers",
          from: { address: "ada@example.test", name: "Ada" },
          sentAt: Date.parse(AT),
          bodyText: "Synthetic numbers",
        },
      ],
    })
    const [calendar] = await store.calendar.saveCalendars(
      calendarAccount,
      [{ externalId: "c", title: "Me", timezone: "UTC", accessRole: "owner", primary: true, syncByDefault: true }],
      1,
    )
    await store.calendar.saveEntries(
      calendar?.id as number,
      [
        {
          externalId: "e1",
          kind: "single",
          status: "confirmed",
          title: "Synthetic planning",
          startsAt: Date.parse(AT),
          endsAt: Date.parse(AT) + 3_600_000,
          participants: [{ email: "ada@example.test", name: "Ada" }],
        },
      ],
      2,
    )

    const ada = await store.people.personOf({ provider: "email", id: "ada@example.test" })
    const identity = ada?.identities.find(({ provider }) => provider === "email")
    expect(identity?.accounts).toEqual(["me@example.test"])
    expect(identity?.seenIn.map(({ account }) => account)).toEqual(["me@example.test"])
  })
})
