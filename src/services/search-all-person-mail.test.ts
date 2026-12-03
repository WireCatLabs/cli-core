import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { Chat } from "../domain/models.js"
import { type AccountKey, type MessageStore, openStore } from "../store/store.js"
import { searchAll } from "./search-all.js"

const CHATS: AccountKey = { provider: "synthetic", account: "500" }
const MAIL: AccountKey = { provider: "email", account: "owner@example.com" }
const live: MessageStore[] = []
afterEach(async () => {
  for (const store of live.splice(0)) await store.close()
})

const dialog = (id: string, title: string): Chat => ({
  id,
  title,
  kind: "dialog",
  unreadCount: 0,
  lastMessageAt: null,
  participantsCount: null,
})

/**
 * Arseny Volk and Mira Sokol each have a Telegram chat with the owner about something else, and one mail about the
 * lease; six other mails say "lease contract" more often and fill the page.
 */
const seeded = async () => {
  const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "search-all-person-mail-")), "store.db") })
  live.push(store)
  await store.accounts.saveAccount(CHATS, { name: "synthetic" })
  await store.people.savePeople(CHATS, [
    { id: "500", name: "Owner" },
    { id: "800", name: "Arseny Volk" },
    { id: "801", name: "Mira Sokol" },
  ])
  await store.chats.saveChats(CHATS, [dialog("d800", "Arseny Volk"), dialog("d801", "Mira Sokol")])
  await store.roster.saveMembers(CHATS, "d800", ["500", "800"])
  await store.roster.saveMembers(CHATS, "d801", ["500", "801"])
  const accountId = await store.accounts.saveAccount(MAIL, { name: null })
  const mails = [
    ...Array.from({ length: 6 }, (_, n) => ({
      from: { address: `agent${n}@realty.example`, name: `Agent ${n}` },
      body: `Lease contract news: the lease contract template, lease contract terms, lease contract ${n}.`,
    })),
    { from: { address: "arseny@volk.example", name: "Arseny Volk" }, body: "Signed the lease, scan attached." },
    { from: { address: "mira@sokol.example", name: "Mira Sokol" }, body: "The lease draft is in the shared folder." },
  ]
  for (const [n, { from, body }] of mails.entries()) {
    const sent = Date.UTC(2026, 0, 5 + n, 9)
    await store.mail.saveThread({
      accountId,
      externalId: `thread-${n}`,
      now: sent,
      emails: [
        {
          externalId: `<${n}@example.com>`,
          subject: `Mail ${n}`,
          from,
          to: [{ address: "owner@example.com", name: null }],
          sentAt: sent,
          receivedAt: sent,
          bodyText: body,
        },
      ],
    })
  }
  await store.searchIndex.upkeep()
  return store
}

const refs = async (store: MessageStore, text: string, quick = false) =>
  (
    await searchAll(store, CHATS, {
      text,
      limit: 3,
      only: ["messages", "mail"],
      later: false,
      ...(quick ? { quick: true } : {}),
      env: { WIRECAT_STATE_DIR: mkdtempSync(join(tmpdir(), "no-model-")) },
    })
  ).items.map(({ ref }) => ref)

describe("search all's named person reads their mail too", () => {
  it("**puts the mail of the person's other identity on top**, which the lane alone leaves off the page", async () => {
    const store = await seeded()
    await store.people.linkIdentities(
      { provider: "synthetic", id: "800" },
      { provider: "email", id: "arseny@volk.example" },
      { method: "manual", by: "owner" },
    )
    const plain = await refs(store, "where is Arseny's lease contract?", true)
    expect(plain.some((ref) => ref.includes("/thread-6/"))).toBe(false)
    expect((await refs(store, "where is Arseny's lease contract?"))[0]).toContain("/thread-6/")
  })

  it("**counts a namesake a name proposal would join**, one hit, while an unproposed namesake adds nothing", async () => {
    const store = await seeded()
    const asked = "where is Mira's lease contract?"
    expect((await refs(store, asked)).some((ref) => ref.includes("/thread-7/"))).toBe(false)

    await store.people.proposeLink({
      identity: { provider: "synthetic", id: "801" },
      with: { provider: "email", id: "mira@sokol.example" },
      signal: "name",
      by: { bot: "people-scan" },
    })
    expect((await refs(store, asked))[0]).toContain("/thread-7/")
  })
})
