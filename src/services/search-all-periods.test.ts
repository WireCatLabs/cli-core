import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { periodGaps } from "../cli/messenger/search-answers.js"
import type { Message } from "../domain/models.js"
import { useProviders } from "../domain/providers.js"
import { type AccountKey, historyStartKey, type MessageStore, openStore } from "../store/store.js"
import { type SearchAllRequest, searchAll } from "./search-all.js"
import { heldPeriodsOf } from "./search-all-periods.js"

const MAIL: AccountKey = { provider: "email", account: "owner@example.com" }
const TG: AccountKey = { provider: "telegram", account: "111" }
const NOW = Date.parse("2026-11-30T12:00:00Z")
const live: MessageStore[] = []
afterEach(async () => {
  for (const store of live.splice(0)) await store.close()
  useProviders([])
})

const said = (chatId: string, id: number, at: string, text: string): Message => ({
  id: String(id),
  chatId,
  senderId: "9",
  senderName: "Ana",
  timestamp: at,
  editedAt: null,
  text,
  outgoing: false,
  attachments: [],
  replyTo: null,
  forwardedFrom: null,
  reactions: null,
})

/**
 * Mail from 2025-01 to 2026-11, and two chats: "club" synced back to its first message in 2019, "work" synced only
 * from 2026-06. One mail profile, two tg profiles on the same account.
 */
const seeded = async () => {
  const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "search-all-periods-")), "store.db") })
  live.push(store)
  await store.accounts.registerProvider({ name: "email", kind: "mail", aliases: [], command: "mail" })
  const accountId = await store.accounts.saveAccount(MAIL, { name: null })
  for (const [n, sent] of ["2025-01-03T09:00:00Z", "2026-11-29T09:00:00Z"].entries())
    await store.mail.saveThread({
      accountId,
      externalId: `thread-${n}`,
      now: Date.parse(sent),
      emails: [
        {
          externalId: `<${n}@example.com>`,
          subject: `Invoice ${n}`,
          from: { address: "billing@example.com", name: "Billing" },
          to: [{ address: MAIL.account, name: null }],
          sentAt: Date.parse(sent),
          receivedAt: Date.parse(sent),
          bodyText: "The invoice is attached.",
        },
      ],
    })
  await store.accounts.saveAccount(TG, { name: null })
  await store.chats.saveChats(
    TG,
    ["club", "work"].map((id) => ({
      id,
      title: `Chat ${id}`,
      kind: "group" as const,
      unreadCount: 0,
      lastMessageAt: null,
      participantsCount: 3,
    })),
  )
  await store.messages.saveMessages(
    TG,
    "club",
    [said("club", 1, "2019-04-02T10:00:00Z", "welcome"), said("club", 2, "2026-11-20T10:00:00Z", "the invoice")],
    { via: "test" },
  )
  await store.sync.markRange(TG, "club", 1, 2)
  await store.sync.setSyncState(TG, historyStartKey("club"), "1")
  await store.messages.saveMessages(
    TG,
    "work",
    [said("work", 1, "2026-06-01T10:00:00Z", "kickoff"), said("work", 2, "2026-11-25T10:00:00Z", "the budget")],
    { via: "test" },
  )
  await store.sync.markRange(TG, "work", 1, 2)
  await store.accounts.saveProfile("mail", "personal", MAIL)
  await store.accounts.saveProfile("tg", "home", TG)
  await store.accounts.saveProfile("tg", "phone", TG)
  await store.searchIndex.upkeep()
  return store
}

const search = (store: MessageStore, text: string, extra: Partial<SearchAllRequest> = {}) =>
  searchAll(
    store,
    TG,
    {
      text,
      limit: 5,
      only: ["messages", "mail"],
      backend: "archive",
      now: NOW,
      timezone: "UTC",
      env: { WIRECAT_STATE_DIR: mkdtempSync(join(tmpdir(), "no-model-")) },
      ...extra,
    },
    { app: { command: "tg" } as never },
  )

describe("search all, what each account holds", () => {
  it("**names the gap and the sync that fills it** when the query's date is before what is held", async () => {
    const store = await seeded()
    const found = await search(store, "invoice date:[2024-03-01 TO 2024-04-01}")
    expect(found.items).toEqual([])
    expect(found.periods).toEqual({
      because: "period",
      asked: { from: "2024-03-01T00:00:00.000Z", to: "2024-03-31T23:59:59.999Z" },
      sources: [
        {
          resource: "messages",
          ...TG,
          earliest: "2019-04-02T10:00:00.000Z",
          latest: "2026-11-25T10:00:00.000Z",
          fullFrom: "2026-06-01T10:00:00.000Z",
          gap: "part",
          sync: {
            command: "tg <profile> messages sync --all --since-time 2024-03-01",
            profiles: ["home", "phone"],
            why: "2 tg profiles are on telegram:111: home, phone; the owner chooses one",
          },
        },
        {
          resource: "mail",
          ...MAIL,
          earliest: "2025-01-03T09:00:00.000Z",
          latest: "2026-11-29T09:00:00.000Z",
          fullFrom: "2025-01-03T09:00:00.000Z",
          gap: "before",
          sync: {
            command: "mail personal sync --query 'invoice date:[2024-03-01 TO 2024-04-01}'",
            profiles: ["personal"],
          },
        },
      ],
    })
    expect(periodGaps(found).missing.map(({ why }) => why)).toEqual([
      "telegram:111 holds messages from 2019-04-02 to 2026-11-25, chats synced in part only from 2026-06-01: some " +
        "of them may miss the start of the period asked; `tg <profile> messages sync --all --since-time 2024-03-01` fills " +
        "it (2 tg profiles are on telegram:111: home, phone; the owner chooses one), a download the owner approves; searched 4 messages in 2 chats",
      "email:owner@example.com holds mail from 2025-01-03 to 2026-11-29: the period asked starts before what it " +
        "holds; `mail personal sync --query 'invoice date:[2024-03-01 TO 2024-04-01}'` fills it, a download the " +
        "owner approves",
    ])
  })

  it("reads a period named in words when nothing is found, and syncs mail from its first day", async () => {
    const store = await seeded()
    const found = await search(store, "zeppelin hangar in March 2024")
    expect(found.periods?.asked).toEqual({ from: "2024-03-01T00:00:00.000Z", to: "2024-03-31T23:59:59.999Z" })
    expect(found.periods?.sources.map(({ sync }) => sync?.command)).toEqual([
      "tg <profile> messages sync --all --since-time 2024-03-01",
      "mail personal sync --since-time 2024-03-01",
    ])
  })

  it("**says nothing** when the hits are inside what every account holds", async () => {
    const store = await seeded()
    const found = await search(store, "invoice date>=2026-11-01")
    expect(found.items.length).toBeGreaterThan(0)
    expect(found.periods).toBeUndefined()
  })

  it("never reads a period named in words as the store being behind: people write about a day before it", async () => {
    const store = await seeded()
    const found = await search(store, "zeppelin hangar today")
    expect(found.periods?.because).toBe("period")
    expect(found.periods?.sources.map(({ gap }) => gap)).toEqual([undefined, undefined])
  })

  it("takes a period named in words beside hits as the time of what they tell, not of when they were written", async () => {
    const store = await seeded()
    const found = await search(store, "when is the invoice due in March 2024?")
    expect(found.items.length).toBeGreaterThan(0)
    expect(found.periods).toBeUndefined()
  })

  it("gives every account's period, without a command, when nothing is found and no period is asked", async () => {
    const store = await seeded()
    const found = await search(store, "zeppelin")
    expect(found.periods?.because).toBe("nothing-found")
    expect(found.periods?.sources.map(({ provider, gap, sync }) => [provider, gap, sync])).toEqual([
      ["telegram", undefined, undefined],
      ["email", undefined, undefined],
    ])
  })

  it("is left out under --quick, and when a date is under OR", async () => {
    const store = await seeded()
    expect((await search(store, "invoice date:2024-03-01", { quick: true })).periods).toBeUndefined()
    const loose = await search(store, "invoice OR date:2024-03-01")
    expect(loose.items.length).toBeGreaterThan(0)
    expect(loose.periods).toBeUndefined()
  })

  it("says nothing beside a page of meaning's neighbours alone, unless the query's date is outside what is held", async () => {
    const store = await seeded()
    const asked = { zone: "UTC", now: NOW, period: undefined, found: 0, shown: 3 }
    const accounts = [{ resource: "mail", ...MAIL }]
    expect(await heldPeriodsOf(store, { ...asked, text: "zeppelin", accounts })).toBeUndefined()
    const dated = await heldPeriodsOf(store, { ...asked, text: "zeppelin date:2024-03-01", accounts, hitFrom: [MAIL] })
    expect(dated?.sources.map(({ gap }) => gap)).toEqual(["before"])
  })
})

describe("search all, only the coverage that can change this answer", () => {
  it("**says nothing of chats held in part beside hits**: the account reaches back past the period asked", async () => {
    const store = await seeded()
    const found = await search(store, "invoice date>=2025-06-01")
    expect(found.items.length).toBeGreaterThan(0)
    expect(found.periods).toBeUndefined()
  })

  it("names the gap of the account the hits come from, not of one that gave none", async () => {
    const store = await seeded()
    const asked = { zone: "UTC", now: NOW, period: undefined, found: 2, shown: 2, text: "invoice date>=2024-06-01" }
    const accounts = [
      { resource: "messages", ...TG },
      { resource: "mail", ...MAIL },
    ]
    const fromMail = await heldPeriodsOf(store, { ...asked, accounts, hitFrom: [MAIL] })
    expect(fromMail?.sources.map(({ provider, gap }) => [provider, gap])).toEqual([["email", "before"]])
    expect(await heldPeriodsOf(store, { ...asked, accounts, hitFrom: [TG] })).toBeUndefined()
  })

  it("keeps every gap of the accounts --source named, chats held in part too", async () => {
    const store = await seeded()
    const found = await search(store, "invoice date>=2024-06-01", { source: "telegram" })
    expect(found.items.length).toBeGreaterThan(0)
    expect(found.periods?.sources.map(({ provider, gap }) => [provider, gap])).toEqual([["telegram", "part"]])
  })

  it("**still names what is held when nothing is found**, but not an account that was never synced", async () => {
    const store = await seeded()
    const EMPTY: AccountKey = { provider: "slack", account: "T1:U1" }
    await store.accounts.saveAccount(EMPTY, { name: null })
    const asked = { zone: "UTC", now: NOW, period: undefined, found: 0, shown: 0, text: "zeppelin date>=2025-06-01" }
    const accounts = [
      { resource: "messages", ...TG },
      { resource: "messages", ...EMPTY },
    ]
    const empty = await heldPeriodsOf(store, { ...asked, accounts })
    expect(empty?.sources.map(({ provider, gap }) => [provider, gap])).toEqual([["telegram", "part"]])
    const neighbours = await heldPeriodsOf(store, { ...asked, shown: 3, accounts, hitFrom: [TG] })
    expect(neighbours?.sources.map(({ provider, gap }) => [provider, gap])).toEqual([["telegram", "part"]])
    expect(periodGaps({ periods: empty, items: [] }).missing[0]?.why).toMatch(
      /^telegram:111 holds messages from 2019-04-02 to 2026-11-25, chats synced in part only from 2026-06-01: /u,
    )
    const named = await heldPeriodsOf(store, { ...asked, accounts, targeted: true })
    expect(named?.sources.map(({ provider, gap }) => [provider, gap])).toEqual([
      ["telegram", "part"],
      ["slack", "empty"],
    ])
  })
})
