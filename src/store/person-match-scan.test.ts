import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { sampleMeeting } from "../meetings/testing/index.js"
import { IDENTITY_LINK_KIND } from "./identity-links.js"
import { openCache } from "./open.js"
import { type AccountKey, type MessageStore, openStore } from "./store.js"

const WORK: AccountKey = { provider: "bitrix24", account: "acme.example", scope: "work" }
const PERSONAL: AccountKey = { provider: "telegram", account: "1", scope: "personal" }
const MAX: AccountKey = { provider: "max", account: "2" }
const owner = { method: "manual", by: "owner" }
const handles: { close(): unknown }[] = []
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close()
})

let path = ""
const open = async () => {
  path = join(mkdtempSync(join(tmpdir(), "person-match-scan-")), "store.db")
  const store = await openStore({ path })
  handles.push(store)
  return store
}

const raw = async () => {
  const database = await openCache(path)
  handles.push(database)
  return database
}

const uidOf = async (store: MessageStore, provider: string, id: string) =>
  (await store.people.personOf({ provider, id }))?.uid as string

const linkProposals = (store: MessageStore) => store.proposedActions.list({ kinds: [IDENTITY_LINK_KIND] })

describe("the same address", () => {
  it("is one person across a work and a personal account", async () => {
    const store = await open()
    await store.accounts.saveAccount(WORK, { name: null })
    await store.accounts.saveAccount(PERSONAL, { name: null })
    await store.people.savePeople(WORK, [{ id: "contact/20", name: "Alice Example", email: "alice@acme.example" }])
    await store.people.savePeople(PERSONAL, [{ id: "5", name: "Alice", email: "Alice@Acme.example" }])

    expect(await uidOf(store, "telegram", "5")).toBe(await uidOf(store, "bitrix24", "contact/20"))
    expect((await linkProposals(store)).items).toEqual([])
  })

  it("joins people an older write left apart, and the scan records it as a rule's merge", async () => {
    const store = await open()
    await store.people.savePeople(WORK, [{ id: "contact/20", name: "Alice Example", email: "alice@acme.example" }])
    await store.people.savePeople(PERSONAL, [{ id: "5", name: "Alice" }])
    ;(await raw()).prepare("UPDATE identities SET email = 'alice@acme.example' WHERE provider = 'telegram'").run()

    const scan = await store.people.scanMatches()

    const alice = await uidOf(store, "bitrix24", "contact/20")
    expect(await uidOf(store, "telegram", "5")).toBe(alice)
    expect(scan.merged).toMatchObject([{ into: alice, signal: "same-email" }])
    expect((await store.people.merges(alice))[0]).toMatchObject({ method: "same-email", by: "rule" })
  })

  it("does not join people again once the owner undid their merge", async () => {
    const store = await open()
    await store.people.savePeople(WORK, [{ id: "contact/20", name: "Alice Example" }])
    const crm = await uidOf(store, "bitrix24", "contact/20")
    await store.people.savePeople(WORK, [{ id: "contact/20", name: "Alice Example", email: "alice@acme.example" }])
    await store.people.undoMerge(await uidOf(store, "email", "alice@acme.example"), crm, "owner")

    const scan = await store.people.scanMatches()

    expect(await uidOf(store, "bitrix24", "contact/20")).toBe(crm)
    expect(await uidOf(store, "email", "alice@acme.example")).not.toBe(crm)
    expect(scan.merged).toEqual([])
    expect(scan.skipped).toMatchObject([{ signal: "same-email", reason: "identity.separated" }])
  })
})

describe("a shared mailbox (NEED-2526)", () => {
  const sharedProposals = async (store: MessageStore) =>
    (await store.people.linkProposals({ limit: 50, offset: 0 })).items.filter(({ signal }) => signal === "email")

  it("with nothing else in common is proposed with a low score and never joined", async () => {
    const store = await open()
    await store.people.savePeople(PERSONAL, [{ id: "5", name: "Ana Diaz", email: "info@shop.example" }])
    await store.people.savePeople(MAX, [{ id: "7", name: "Bo Lind", email: "info@shop.example" }])

    const scan = await store.people.scanMatches({ full: true })

    expect(scan.merged).toEqual([])
    expect(await uidOf(store, "telegram", "5")).not.toBe(await uidOf(store, "max", "7"))
    expect(await sharedProposals(store)).toMatchObject([
      { joins: "person", shared: "role", score: 0.1, reason: "both have the shared mailbox info@shop.example" },
    ])
  })

  it("starts hr@ below info@: one person often reads hr@ alone", async () => {
    const store = await open()
    await store.people.savePeople(PERSONAL, [
      { id: "5", name: "Ana Diaz", email: "info@shop.example" },
      { id: "6", name: "Eva Ruiz", email: "hr@shop.example" },
    ])
    await store.people.savePeople(MAX, [
      { id: "7", name: "Bo Lind", email: "info@shop.example" },
      { id: "8", name: "Lu Park", email: "hr@shop.example" },
    ])

    await store.people.scanMatches({ full: true })

    const found = await sharedProposals(store)
    expect(found.map(({ mailbox, score }) => [mailbox, score]).sort()).toEqual([
      ["hr@shop.example", 0.05],
      ["info@shop.example", 0.1],
    ])
  })

  it("scores higher when the two people have one name, and higher again with a chat they are both in", async () => {
    const store = await open()
    // One word each: a first and last name joins the two by name before the mailbox is weighed.
    await store.people.savePeople(PERSONAL, [
      { id: "5", name: "Ana", email: "info@shop.example" },
      { id: "6", name: "ana", email: "info@shop.example" },
      { id: "8", name: "Bo", email: "hello@cafe.example" },
      { id: "9", name: "Bo", email: "hello@cafe.example" },
    ])
    await store.chats.saveChats(PERSONAL, [
      { id: "g", title: "g", kind: "group", unreadCount: 0, lastMessageAt: null, participantsCount: 40 },
    ])
    await store.roster.saveMembers(PERSONAL, "g", ["8", "9"])

    await store.people.scanMatches({ full: true })

    const found = await sharedProposals(store)
    expect(found.map(({ identity, score }) => [identity, score]).sort()).toEqual([
      ["telegram:5", 0.5],
      ["telegram:8", 0.7],
    ])
    expect(found.find(({ score }) => score === 0.7)?.reason).toBe(
      "both have the shared mailbox hello@cafe.example; the same name «Bo»; a chat they are both in",
    )
    expect(found.find(({ score }) => score === 0.7)?.evidence).toHaveLength(1)
  })

  it("never keeps a messenger's phone from joining the two people who have it", async () => {
    const store = await open()
    await store.people.savePeople(PERSONAL, [
      { id: "6", name: "Bo Lind", email: "hello@cafe.example", phone: "+34 600 000 001" },
    ])
    await store.people.savePeople(MAX, [
      { id: "8", name: "Bo Lind", email: "hello@cafe.example", phone: "+34600000001" },
    ])

    const scan = await store.people.scanMatches({ full: true })

    expect(scan.merged).toMatchObject([{ signal: "same-phone" }])
    expect(await uidOf(store, "telegram", "6")).toBe(await uidOf(store, "max", "8"))
    expect(await sharedProposals(store)).toEqual([])
  })

  it("is proposed on the first pass after an older one, which never proposed it", async () => {
    const store = await open()
    await store.people.savePeople(PERSONAL, [{ id: "5", name: "Ana Diaz", email: "info@shop.example" }])
    await store.people.savePeople(MAX, [{ id: "7", name: "Bo Lind", email: "info@shop.example" }])
    const now = await store.people.scanMatches()
    const database = await raw()
    const [proposal] = await sharedProposals(store)
    database.prepare("DELETE FROM proposed_actions WHERE id = ?").run(Number(proposal?.id))
    const cursor = JSON.parse(
      String(database.prepare("SELECT value FROM store_settings WHERE key = 'people.scan'").get()?.value),
    )
    delete cursor.rules
    database.prepare("UPDATE store_settings SET value = ? WHERE key = 'people.scan'").run(JSON.stringify(cursor))

    const next = await store.people.scanMatches()

    expect([now.full, next.full]).toEqual([true, true])
    expect(await sharedProposals(store)).toHaveLength(1)
    expect((await store.people.scanMatches()).full).toBe(false)
  })

  it("from the no-reply family proposes no one", async () => {
    const store = await open()
    await store.people.savePeople(PERSONAL, [{ id: "5", name: "Ana Diaz", email: "noreply@shop.example" }])
    await store.people.savePeople(MAX, [{ id: "7", name: "Bo Lind", email: "noreply@shop.example" }])

    const scan = await store.people.scanMatches({ full: true })

    expect(scan.merged).toEqual([])
    expect(await sharedProposals(store)).toEqual([])
  })

  it("two contacts of one CRM list have is a company's line, proposed and never joined", async () => {
    const store = await open()
    await store.people.savePeople(WORK, [
      { id: "contact/1", name: "Ana Diaz", email: "ana.desk@shop.example" },
      { id: "contact/2", name: "Bo Lind", email: "ana.desk@shop.example" },
    ])

    const scan = await store.people.scanMatches({ full: true })

    expect(scan.merged).toEqual([])
    const lines = await sharedProposals(store)
    expect(lines.length).toBeGreaterThan(0)
    expect(lines.every(({ shared, score }) => shared === "line" && score === 0.1)).toBe(true)
  })
})

describe("a company's mailbox, the owner's third answer (NEED-2528)", () => {
  const sharedPair = async () => {
    const store = await open()
    await store.people.savePeople(PERSONAL, [{ id: "5", name: "Ana Diaz", email: "info@shop.example" }])
    await store.people.savePeople(MAX, [{ id: "7", name: "Bo Lind", email: "info@shop.example" }])
    await store.people.scanMatches({ full: true })
    const [proposal] = (await store.people.linkProposals({ limit: 50, offset: 0 })).items
    return { store, id: proposal?.id as string }
  }
  const holders = async () =>
    (await raw())
      .prepare(
        "SELECT o.name, oi.method, oi.author FROM organization_identities oi JOIN organizations o " +
          "ON o.id = oi.organization_id JOIN identities i ON i.id = oi.identity_id WHERE i.provider = 'email' " +
          "AND i.external_id = 'info@shop.example'",
      )
      .all()

  it("gives the address to a new company of its domain, joins nobody, and is not proposed again", async () => {
    const { store, id } = await sharedPair()

    const decided = await store.people.decideLink(id, { confirm: false, by: "owner", company: {} })
    const rescan = await store.people.scanMatches({ full: true })

    expect(decided).toMatchObject({ status: "rejected", result: { dismissed: true, mailbox: "info@shop.example" } })
    expect(await holders()).toEqual([{ name: "shop.example", method: "proposal", author: "owner" }])
    expect(await uidOf(store, "telegram", "5")).not.toBe(await uidOf(store, "max", "7"))
    expect(rescan.proposed).toEqual([])
    expect((await store.people.linkProposals({ limit: 50, offset: 0 })).items).toEqual([])
  })

  it("with all closes every pair on the address in one decision; without it only the pair asked about", async () => {
    const store = await open()
    await store.people.savePeople(PERSONAL, [{ id: "5", name: "Ana Diaz", email: "info@shop.example" }])
    await store.people.savePeople(MAX, [
      { id: "7", name: "Bo Lind", email: "info@shop.example" },
      { id: "8", name: "Cy Moss", email: "info@shop.example" },
    ])
    await store.people.scanMatches({ full: true })
    const listed = (await store.people.linkProposals({ limit: 50, offset: 0 })).items
    const [first, ...rest] = listed.map(({ id }) => id) as [string, ...string[]]

    await store.people.decideLink(first, { confirm: false, by: "owner", company: {} })
    const left = (await store.people.linkProposals({ limit: 50, offset: 0 })).items.map(({ id }) => id)
    const decided = await store.people.decideLink(rest[0] as string, {
      confirm: false,
      by: "owner",
      company: { all: true },
    })
    const rescan = await store.people.scanMatches({ full: true })

    expect(listed).toHaveLength(3)
    expect(new Set(listed.map(({ candidates }) => candidates.length))).toEqual(new Set([3]))
    expect(new Set(listed.map(({ mailbox }) => mailbox))).toEqual(new Set(["info@shop.example"]))
    expect(left.sort()).toEqual([...rest].sort())
    expect(decided.result).toMatchObject({ closed: [rest[0], rest[1]] })
    expect((await store.people.linkProposals({ limit: 50, offset: 0 })).items).toEqual([])
    expect(rescan.proposed).toEqual([])
    expect(rescan.merged).toEqual([])
  })

  it("gives it to the organization the owner names, or to the one that holds the company's domain", async () => {
    const { store, id } = await sharedPair()
    const shop = await store.knowledge.addOrganization({ kind: "company", name: "Shop" })

    const decided = await store.people.decideLink(id, {
      confirm: false,
      by: "owner",
      company: { organization: Number(shop.id) },
    })

    expect(decided.result).toMatchObject({ organization: `organization:${shop.id}` })
    expect(await holders()).toEqual([{ name: "Shop", method: "proposal", author: "owner" }])
  })

  it("is refused to an agent, on a proposal that is not about a shared mailbox, and on an unknown organization", async () => {
    const { store, id } = await sharedPair()
    await store.people.savePeople(MAX, [{ id: "8", name: "Cas" }])
    const agents = await store.people.proposeLink({
      identity: { provider: "max", id: "7" },
      with: { provider: "max", id: "8" },
      signal: "agent",
      by: { bot: "helper" },
    })

    await expect(
      store.people.decideLink(id, { confirm: false, by: { bot: "helper", reason: "same inbox" }, company: {} }),
    ).rejects.toMatchObject({ code: "permission_error" })
    await expect(
      store.people.decideLink(agents.id, { confirm: false, by: "owner", company: {} }),
    ).rejects.toMatchObject({ details: { reason: "identity.not-shared" } })
    await expect(
      store.people.decideLink(id, { confirm: false, by: "owner", company: { organization: 999 } }),
    ).rejects.toMatchObject({ code: "not_found" })
    expect(await holders()).toEqual([])
  })
})

describe("a company's address on a match that is not about a shared mailbox (Desktop #331)", () => {
  it("gives the address the owner names to the company, and keeps the two people apart", async () => {
    const store = await open()
    await store.people.savePeople(PERSONAL, [{ id: "5", name: "Kai Berg", email: "b2b@telco.example" }])
    await store.people.savePeople(MAX, [{ id: "7", name: "Kai Berg", email: "kai@gmail.com" }])
    const proposed = await store.people.proposeLink({
      identity: { provider: "max", id: "7" },
      with: { provider: "telegram", id: "5" },
      signal: "agent",
      by: { bot: "helper" },
    })

    await expect(
      store.people.decideLink(proposed.id, { confirm: false, by: "owner", company: {} }),
    ).rejects.toMatchObject({ details: { reason: "identity.not-shared", candidates: ["b2b@telco.example"] } })
    await expect(
      store.people.decideLink(proposed.id, { confirm: false, by: "owner", company: { mailbox: "kai@gmail.com" } }),
    ).rejects.toMatchObject({ details: { reason: "identity.not-shared" } })
    const decided = await store.people.decideLink(proposed.id, {
      confirm: false,
      by: "owner",
      company: { mailbox: "email:b2b@telco.example", name: "Telco" },
    })

    expect(decided).toMatchObject({ status: "rejected", result: { dismissed: true, mailbox: "b2b@telco.example" } })
    expect(await uidOf(store, "telegram", "5")).not.toBe(await uidOf(store, "max", "7"))
    const held = (await raw())
      .prepare(
        "SELECT o.name FROM organization_identities oi JOIN organizations o ON o.id = oi.organization_id " +
          "JOIN identities i ON i.id = oi.identity_id WHERE i.provider = 'email' AND i.external_id = 'b2b@telco.example'",
      )
      .all()
    expect(held).toEqual([{ name: "Telco" }])
  })
})

describe("a match whose two people are a company's mailboxes (NEED-2573)", () => {
  const MAIL: AccountKey = { provider: "email", account: "me@home.example" }
  const kindOf = async (store: MessageStore, provider: string, id: string) => {
    const uid = await uidOf(store, provider, id)
    return (await store.people.list({ kind: "all", limit: 50 })).items.find((one) => one.person === `person:${uid}`)
      ?.kind
  }
  const mailboxPair = async () => {
    const store = await open()
    await store.people.savePeople(MAIL, [
      // One word: a two-word name would join the two by name before anyone is asked.
      { id: "pro@synthetic-telco.com", name: "Telcobiz", email: "pro@synthetic-telco.com" },
      { id: "b2b@synthetic-telco.com", name: "telcobiz", email: "b2b@synthetic-telco.com" },
    ])
    await store.people.scanMatches({ full: true })
    const [proposal] = (await store.people.linkProposals({ limit: 50, offset: 0 })).items
    return { store, proposal }
  }

  it("gives every address to one company named after them; they become the company's, and are not proposed again", async () => {
    const { store, proposal } = await mailboxPair()

    const decided = await store.people.decideLink(proposal?.id as string, {
      confirm: false,
      by: "owner",
      organization: {},
    })
    const rescan = await store.people.scanMatches({ full: true })

    expect(proposal?.signal).toBe("name")
    expect(decided).toMatchObject({
      status: "rejected",
      result: {
        mailboxes: ["b2b@synthetic-telco.com", "pro@synthetic-telco.com"],
        closed: [proposal?.id],
      },
    })
    const result = decided.result as { organization: string; people: string[] }
    expect([...result.people].sort()).toEqual([...(proposal?.persons ?? [])].sort())
    const named = (await raw()).prepare("SELECT name FROM organizations").all()
    expect(named).toHaveLength(1)
    expect(String(named[0]?.name).toLowerCase()).toBe("telcobiz")
    expect(await kindOf(store, "email", "pro@synthetic-telco.com")).toBe("organization")
    expect(await kindOf(store, "email", "b2b@synthetic-telco.com")).toBe("organization")
    expect(await uidOf(store, "email", "pro@synthetic-telco.com")).not.toBe(
      await uidOf(store, "email", "b2b@synthetic-telco.com"),
    )
    expect(rescan.proposed).toEqual([])
    expect((await store.people.linkProposals({ limit: 50, offset: 0 })).items).toEqual([])
  })

  it("leaves a person who holds more their other identities, and they stay a person", async () => {
    const store = await open()
    await store.people.savePeople(MAIL, [
      { id: "desk@synthetic-telco.com", name: "Kai Berg", email: "desk@synthetic-telco.com" },
    ])
    await store.people.savePeople(PERSONAL, [{ id: "5", name: "Kai Berg" }])
    await store.people.linkIdentities(
      { provider: "email", id: "desk@synthetic-telco.com" },
      { provider: "telegram", id: "5" },
      owner,
    )
    await store.people.savePeople(MAIL, [
      { id: "info@synthetic-telco.com", name: "Kai Berg", email: "info@synthetic-telco.com" },
    ])
    const proposed = await store.people.proposeLink({
      identity: { provider: "email", id: "info@synthetic-telco.com" },
      with: { provider: "email", id: "desk@synthetic-telco.com" },
      signal: "agent",
      by: { bot: "helper" },
    })
    const kai = await uidOf(store, "telegram", "5")

    const decided = await store.people.decideLink(proposed.id, {
      confirm: false,
      by: "owner",
      organization: { name: "Telco" },
    })

    expect(decided.result).toMatchObject({ mailboxes: ["desk@synthetic-telco.com", "info@synthetic-telco.com"] })
    expect((decided.result as { people: string[] }).people).toEqual([
      `person:${await uidOf(store, "email", "info@synthetic-telco.com")}`,
    ])
    expect(await uidOf(store, "telegram", "5")).toBe(kai)
    expect(await uidOf(store, "email", "desk@synthetic-telco.com")).not.toBe(kai)
    expect(["person", "stranger"]).toContain(await kindOf(store, "telegram", "5"))
  })

  it("asks for a name on free mail, and refuses an unknown organization and an agent", async () => {
    const store = await open()
    await store.people.savePeople(MAIL, [
      { id: "a.shop@gmail.com", name: "Shop", email: "a.shop@gmail.com" },
      { id: "b.shop@gmail.com", name: "Shop", email: "b.shop@gmail.com" },
    ])
    const proposed = await store.people.proposeLink({
      identity: { provider: "email", id: "a.shop@gmail.com" },
      with: { provider: "email", id: "b.shop@gmail.com" },
      signal: "agent",
      by: { bot: "helper" },
    })

    await expect(
      store.people.decideLink(proposed.id, { confirm: false, by: "owner", organization: {} }),
    ).rejects.toMatchObject({ details: { reason: "organization.unnamed" } })
    await expect(
      store.people.decideLink(proposed.id, { confirm: false, by: "owner", organization: { organization: 999 } }),
    ).rejects.toMatchObject({ details: { reason: "organization.not-found" } })
    await expect(
      store.people.decideLink(proposed.id, { confirm: false, by: { bot: "helper", reason: "x" }, organization: {} }),
    ).rejects.toMatchObject({ code: "permission_error" })
    const decided = await store.people.decideLink(proposed.id, {
      confirm: false,
      by: "owner",
      organization: { name: "Shop" },
    })
    expect((decided.result as { people: string[] }).people).toHaveLength(2)
  })
})

describe("a phone", () => {
  it("joins the two people who have it, whether kept with or without the +", async () => {
    const store = await open()
    await store.people.savePeople(PERSONAL, [{ id: "5", name: "Ana", phone: "79001234567" }])
    await store.people.savePeople(MAX, [{ id: "7", name: "Anya", phone: "+79001234567" }])

    const scan = await store.people.scanMatches()

    expect(await uidOf(store, "telegram", "5")).toBe(await uidOf(store, "max", "7"))
    expect(scan.merged).toMatchObject([{ signal: "same-phone" }])
  })

  it("reads a CRM's formatted international number, and never guesses the country of a national one", async () => {
    const store = await open()
    await store.people.savePeople(PERSONAL, [{ id: "5", name: "Ana", phone: "79001234567" }])
    await store.people.savePeople(WORK, [{ id: "contact/20", name: "Ana Example", phone: "+7 (900) 123-45-67" }])
    await store.people.savePeople(MAX, [{ id: "7", name: "Anya", phone: "8 900 123-45-67" }])

    const scan = await store.people.scanMatches()

    expect(await uidOf(store, "bitrix24", "contact/20")).toBe(await uidOf(store, "telegram", "5"))
    expect(await uidOf(store, "max", "7")).not.toBe(await uidOf(store, "telegram", "5"))
    expect(scan.merged).toHaveLength(1)
  })

  it("neither joins nor proposes a contact with the owner's number, and the owner's own link keeps the owner", async () => {
    const store = await open()
    await store.people.savePeople(WORK, [{ id: "contact/20", name: "Slava Example", phone: "+7 900 123-45-67" }])
    await store.people.savePeople(PERSONAL, [{ id: "9", name: "Slava", phone: "79001234567" }])
    const me = { uid: await uidOf(store, "telegram", "9") }
    const database = await raw()
    database.prepare("UPDATE persons SET owner = 0").run()
    database.prepare("UPDATE persons SET owner = 1 WHERE id = ?").run(Number(me.uid))
    expect(Number(me.uid)).toBeGreaterThan(Number(await uidOf(store, "bitrix24", "contact/20")))

    const scan = await store.people.scanMatches()

    expect(scan.merged).toEqual([])
    expect(scan.proposed).toEqual([])
    expect(scan.skipped).toMatchObject([{ reason: "identity.owner" }])
    expect((await store.people.owner())?.identities.map(({ provider }) => provider)).toEqual(["telegram"])
    await store.people.linkIdentities(
      { provider: "telegram", id: "9" },
      { provider: "bitrix24", id: "contact/20" },
      { method: "manual", by: "owner" },
    )
    const owner = await store.people.owner()
    expect(owner?.uid).toBe(me.uid)
    expect(owner?.identities.map(({ provider }) => provider).sort()).toEqual(["bitrix24", "telegram"])
  })

  it("never joins two people the owner separated", async () => {
    const store = await open()
    await store.people.savePeople(PERSONAL, [{ id: "5", name: "Ana", phone: "79001234567" }])
    await store.people.savePeople(MAX, [{ id: "7", name: "Anya", phone: "79001234567" }])
    await store.people.linkIdentities({ provider: "telegram", id: "5" }, { provider: "max", id: "7" }, owner)
    await store.people.unlinkIdentity({ provider: "max", id: "7" }, owner)

    const scan = await store.people.scanMatches()

    expect(await uidOf(store, "telegram", "5")).not.toBe(await uidOf(store, "max", "7"))
    expect(scan.skipped).toMatchObject([{ signal: "same-phone", reason: "identity.separated" }])
  })

  it("that three people share proposes each pair once, a later pass looks only at what changed, and a rejected pair stays rejected", async () => {
    const store = await open()
    await store.people.savePeople(PERSONAL, [
      { id: "5", name: "Ana", phone: "79001234567" },
      { id: "6", name: "Bea", phone: "79001234567" },
    ])
    await store.people.savePeople(MAX, [{ id: "7", name: "Cas", phone: "+79001234567" }])

    const first = await store.people.scanMatches()

    expect(first.merged).toEqual([])
    expect(first.proposed).toHaveLength(3)
    expect(first.proposed.every(({ opened, signal }) => opened && signal === "phone")).toBe(true)
    const [rejected] = first.proposed
    await store.people.decideLink(rejected?.id as string, { confirm: false, by: "owner" })

    expect((await store.people.scanMatches()).proposed).toEqual([])
    const again = await store.people.scanMatches({ full: true })

    expect(again.proposed.map(({ id, opened }) => ({ id, opened }))).toEqual(
      first.proposed.slice(1).map(({ id }) => ({ id, opened: false })),
    )
    expect(again.skipped).toMatchObject([{ reason: "identity.rejected" }])
    expect((await linkProposals(store)).items).toHaveLength(3)
    expect((await store.people.linkProposals({ limit: 50, offset: 0 })).items.map(({ score }) => score)).toEqual([
      0.4, 0.4,
    ])
  })
})

describe("scores on one scale (NEED-2529)", () => {
  const CRM: AccountKey = { provider: "bitrix24", account: "acme.example" }
  const CARDS: AccountKey = { provider: "amocrm", account: "acme" }
  const crmPhonePair = async () => {
    const store = await open()
    await store.people.savePeople(CRM, [{ id: "c1", name: "Kai B", phone: "+7 900 555-00-00" }])
    await store.people.savePeople(CARDS, [{ id: "c2", name: "Kai C", phone: "+79005550000" }])
    return store
  }

  it("gives a phone two CRM contacts alone have 0.7, and lists it before a shared mailbox's 0.1", async () => {
    const store = await crmPhonePair()
    await store.people.savePeople(PERSONAL, [{ id: "5", name: "Ana Diaz", email: "info@shop.example" }])
    await store.people.savePeople(MAX, [{ id: "7", name: "Bo Lind", email: "info@shop.example" }])

    const scan = await store.people.scanMatches({ full: true })
    const listed = (await store.people.linkProposals({ order: "score", limit: 50, offset: 0 })).items

    expect(scan.merged).toEqual([])
    expect(listed.map(({ signal, score }) => [signal, score])).toEqual([
      ["phone", 0.7],
      ["email", 0.1],
    ])
  })

  it("fills the score of an open rule proposal made before scores, and leaves a decided one as it was", async () => {
    const store = await crmPhonePair()
    await store.people.savePeople(CRM, [{ id: "c3", name: "Lu D", phone: "+7 900 555-11-11" }])
    await store.people.savePeople(CARDS, [{ id: "c4", name: "Lu E", phone: "+79005551111" }])
    await store.people.scanMatches({ full: true })
    const [open, decided] = (await linkProposals(store)).items.map(({ id }) => id)
    await store.people.decideLink(decided as string, { confirm: false, by: "owner" })
    const database = await raw()
    database.prepare("UPDATE proposed_actions SET payload = json_set(payload, '$.score', json('null'))").run()

    await store.people.scanMatches({ full: true })
    const scores = Object.fromEntries(
      (await store.people.linkProposals({ status: "all", limit: 50, offset: 0 })).items.map(({ id, score }) => [
        id,
        score,
      ]),
    )

    expect(scores).toEqual({ [open as string]: 0.7, [decided as string]: null })
  })
})

describe("a meeting guest's typed address", () => {
  it("is proposed for the one person who has it, and the owner's confirm moves only the guest", async () => {
    const store = await open()
    // Another name than the guest's: one first and last name alone joins two people (the 2026-12-03 ruling).
    await store.people.savePeople(WORK, [{ id: "contact/20", name: "Alice Contact", email: "alice@example.com" }])
    const meeting = sampleMeeting()
    meeting.meeting.accountId = await store.accounts.saveAccount({ provider: "zoom", account: "me" }, { name: null })
    await store.meetings.saveMeeting(meeting)
    const alice = await uidOf(store, "bitrix24", "contact/20")

    const scan = await store.people.scanMatches()

    expect(scan.merged).toEqual([])
    expect(scan.proposed).toMatchObject([{ signal: "guest-email", opened: true }])
    expect((await store.people.linkProposals({ limit: 50, offset: 0 })).items).toMatchObject([{ score: 0.5 }])
    expect(await uidOf(store, "example", "alice-example")).not.toBe(alice)
    await store.people.decideLink(scan.proposed[0]?.id as string, { confirm: true, by: "owner" })
    expect(await uidOf(store, "example", "alice-example")).toBe(alice)
  })
})

// `Sasha` may be Aleksandr or Aleksandra, so these names never join by name and the traces still decide.
describe("the same name and a shared trace", () => {
  const TG: AccountKey = { provider: "telegram", account: "1" }
  const MAIL: AccountKey = { provider: "email", account: "me@example.test" }
  const nameProposals = async (store: MessageStore) =>
    (await store.people.linkProposals({ limit: 50, offset: 0 })).items.filter(({ signal }) => signal === "name")

  it("proposes two people with one name in a chat they share, and never joins them", async () => {
    const store = await open()
    await store.people.savePeople(TG, [
      { id: "1", name: "Sasha Weber" },
      { id: "2", name: '"weber sasha"' },
    ])
    await store.chats.saveChats(TG, [
      { id: "g", title: "g", kind: "group", unreadCount: 0, lastMessageAt: null, participantsCount: 400 },
    ])
    await store.roster.saveMembers(TG, "g", ["1", "2"])

    const scan = await store.people.scanMatches({ full: true })

    expect(scan.merged).toEqual([])
    const [proposal] = await nameProposals(store)
    expect(proposal).toMatchObject({
      joins: "person",
      score: 0.5,
      reason: expect.stringContaining("a chat they are both in"),
    })
    expect(proposal?.evidence).toHaveLength(1)
    expect(await uidOf(store, "telegram", "1")).not.toBe(await uidOf(store, "telegram", "2"))
  })

  it("proposes on a company's domain, but not on a free mailbox or a role address", async () => {
    const store = await open()
    await store.people.savePeople(MAIL, [
      { id: "sasha@acme.example", name: "Sasha Diaz" },
      { id: "s.diaz@acme.example", name: "Diaz Sasha" },
      { id: "sasha@gmail.com", name: "Sasha Lind" },
      { id: "sasha.lind@gmail.com", name: "Sasha Lind" },
      { id: "info@shop.example", name: "Sasha Moss" },
      { id: "sales@shop.example", name: "Sasha Moss" },
    ])

    await store.people.scanMatches({ full: true })

    const found = await nameProposals(store)
    expect(found).toHaveLength(1)
    expect(found[0]?.reason).toContain("acme.example")
    expect(found[0]?.score).toBe(0.5)
  })

  it("leaves one name alone without a trace, and skips a name more than six people have", async () => {
    const store = await open()
    await store.people.savePeople(TG, [
      { id: "10", name: "Sasha Petrov" },
      { id: "11", name: "Petrov Sasha" },
    ])
    await store.people.savePeople(
      MAIL,
      Array.from({ length: 7 }, (_, n) => ({ id: `al${n}@acme.example`, name: "Sasha Common" })),
    )

    const scan = await store.people.scanMatches({ full: true })

    expect(await nameProposals(store)).toEqual([])
    expect(scan.skipped).toEqual(
      expect.arrayContaining([expect.objectContaining({ signal: "name", reason: "identity.common-name" })]),
    )
  })
})

describe("the same name on a bot, a program or a company", () => {
  const MAIL: AccountKey = { provider: "email", account: "me@example.test" }
  const nameProposals = async (store: MessageStore) =>
    (await store.people.linkProposals({ limit: 50, offset: 0 })).items.filter(({ signal }) => signal === "name")
  const newsletter = Array.from({ length: 4 }, (_, n) => ({
    id: `author+topic${n}@newsletter.ru`,
    name: "Sasha Author",
  }))

  it("proposes no one, and drops the proposals made before the sender was known to be a program", async () => {
    const store = await open()
    await store.accounts.saveAccount(MAIL, { name: null })
    await store.people.savePeople(MAIL, newsletter)
    await store.people.scanMatches({ full: true })
    expect(await nameProposals(store)).toHaveLength(6)

    const database = await raw()
    const account = Number(database.prepare("SELECT id FROM accounts WHERE provider = 'email'").get()?.id)
    for (const { id } of newsletter)
      database
        .prepare(
          "INSERT INTO account_identities (account_id, identity_id, created_at, updated_at, mail_signals) " +
            "SELECT ?, id, 0, 0, '[\"bulk_never_replied\"]' FROM identities WHERE provider = 'email' " +
            "AND external_id = ? ON CONFLICT DO UPDATE SET mail_signals = excluded.mail_signals",
        )
        .run(account, id)
    expect((await store.people.listBots({ limit: 10 })).total).toBe(4)

    await store.people.scanMatches()
    expect(await nameProposals(store)).toEqual([])

    const scan = await store.people.scanMatches({ full: true })

    expect(await nameProposals(store)).toEqual([])
    // A bot's identities sit on no person, so no scan sees them.
    expect(scan.proposed).toEqual([])
  })

  it("leaves a newsletter's senders known as programs to their bots, never joined by name", async () => {
    const store = await open()
    await store.accounts.saveAccount(MAIL, { name: null })
    const senders = newsletter.map((one) => ({ ...one, name: "Ann Author" }))
    await store.people.savePeople(MAIL, senders)

    const database = await raw()
    const account = Number(database.prepare("SELECT id FROM accounts WHERE provider = 'email'").get()?.id)
    for (const { id } of senders)
      database
        .prepare(
          "INSERT INTO account_identities (account_id, identity_id, created_at, updated_at, mail_signals) " +
            "SELECT ?, id, 0, 0, '[\"bulk_never_replied\"]' FROM identities WHERE provider = 'email' " +
            "AND external_id = ? ON CONFLICT DO UPDATE SET mail_signals = excluded.mail_signals",
        )
        .run(account, id)
    const scan = await store.people.scanMatches({ full: true })

    expect(scan.merged).toEqual([])
    expect((await store.people.listBots({ limit: 10 })).total).toBe(4)
    expect(await nameProposals(store)).toEqual([])
  })

  it("never joins a bot or an organization by name, and still joins two people of that name", async () => {
    const store = await open()
    await store.people.savePeople(MAIL, [
      { id: "ann@acme.ru", name: "Ann Lee" },
      { id: "a.lee@acme.ru", name: "Ann Lee" },
      { id: "lee.bot@acme.ru", name: "Ann Lee" },
      { id: "info.lee@acme.ru", name: "Ann Lee" },
    ])
    const database = await raw()
    database.prepare("UPDATE identities SET bot = 1 WHERE external_id = 'lee.bot@acme.ru'").run()
    database
      .prepare("INSERT INTO organizations (kind, name, created_at, updated_at) VALUES ('company', 'Acme', 0, 0)")
      .run()
    database
      .prepare(
        "INSERT INTO organization_identities (identity_id, organization_id, method, author, created_at, updated_at) " +
          "SELECT i.id, o.id, 'manual', 'owner', 0, 0 FROM identities i, organizations o " +
          "WHERE i.external_id = 'info.lee@acme.ru'",
      )
      .run()

    const scan = await store.people.scanMatches({ full: true })

    expect(scan.merged).toMatchObject([{ signal: "same-name" }])
    const ann = await uidOf(store, "email", "ann@acme.ru")
    expect(await uidOf(store, "email", "a.lee@acme.ru")).toBe(ann)
    expect(await uidOf(store, "email", "info.lee@acme.ru")).not.toBe(ann)
    expect(await nameProposals(store)).toEqual([])
  })
})

describe("the same company in the CRM", () => {
  it("proposes two CRM contacts of one name whom the CRM puts in one company, and not two without one", async () => {
    const store = await open()
    await store.crm.saveOrganizations(WORK, [{ externalId: "c1", name: "Acme Ltd" }])
    const atAcme = [{ externalId: "c1" }]
    await store.crm.savePeople(WORK, [
      { externalId: "1", name: "Sasha Berg", organizations: atAcme },
      { externalId: "2", name: "Sasha Berg", organizations: atAcme },
      { externalId: "3", name: "Sasha Park" },
      { externalId: "4", name: "Sasha Park" },
    ])

    await store.people.scanMatches({ full: true })

    const found = (await store.people.linkProposals({ limit: 50, offset: 0 })).items.filter(
      ({ signal }) => signal === "name",
    )
    expect(found).toMatchObject([{ score: 0.5, reason: "same name «Sasha Berg» and the same company in the CRM" }])
    expect(found[0]?.evidence).toEqual([expect.stringMatching(/^organization:\d+$/)])
  })
})

describe("one name in private chats on two messengers", () => {
  const WA: AccountKey = { provider: "whatsapp", account: "3" }
  const dialog = async (store: MessageStore, account: AccountKey, id: string, answered: boolean) => {
    await store.chats.saveChats(account, [
      { id, title: id, kind: "dialog", unreadCount: 0, lastMessageAt: null, participantsCount: 2 },
    ])
    const message = (n: string, outgoing: boolean) => ({
      ...{ id: n, chatId: id, senderId: outgoing ? null : id, senderName: null, editedAt: null, outgoing },
      ...{ timestamp: new Date(Date.UTC(2026, 9, 1, 10, Number(n))).toISOString(), text: "synthetic" },
      ...{ attachments: [], replyTo: null, forwardedFrom: null, reactions: null },
    })
    await store.messages.saveMessages(account, id, [message("1", false), ...(answered ? [message("2", true)] : [])], {
      via: "history",
    })
  }

  it("is proposed at 0.3 when the owner talks to both, and not when one side never got an answer", async () => {
    const store = await open()
    await store.people.savePeople(WA, [
      { id: "555@lid", name: "Mila" },
      { id: "556@lid", name: "Rus" },
    ])
    await store.people.savePeople(PERSONAL, [
      { id: "77", name: "Mila" },
      { id: "78", name: "Rus" },
    ])
    await dialog(store, WA, "555@lid", true)
    await dialog(store, PERSONAL, "77", true)
    await dialog(store, WA, "556@lid", true)
    await dialog(store, PERSONAL, "78", false)

    await store.people.scanMatches({ full: true })

    const found = (await store.people.linkProposals({ limit: 50, offset: 0 })).items
    expect(found).toMatchObject([
      { signal: "name", score: 0.3, reason: "same name «Mila» in private chats on whatsapp and telegram" },
    ])
  })
})

describe("a person on one of the owner's own accounts", () => {
  it("takes the fullest name of their other identities, not the account's label", async () => {
    const store = await open()
    await store.accounts.saveAccount(MAX, { name: "Mila 2" })
    await store.people.savePeople(MAX, [{ id: "2", name: "Mila 2" }])
    await store.people.savePeople(PERSONAL, [{ id: "77", name: "Mila" }])
    const mail: AccountKey = { provider: "email", account: "me@shop.example" }
    await store.people.savePeople(mail, [
      { id: "mila@home.example", name: "Mila Orlova" },
      { id: "m.orlova@work.example", name: "Mila K. Orlova" },
    ])
    const owner = { method: "manual", by: "owner" }
    for (const other of [
      { provider: "telegram", id: "77" },
      { provider: "email", id: "mila@home.example" },
      { provider: "email", id: "m.orlova@work.example" },
    ])
      await store.people.linkIdentities({ provider: "max", id: "2" }, other, owner)

    await store.people.scanMatches({ full: true })

    const person = await store.people.personOf({ provider: "max", id: "2" })
    expect(person?.name).toBe("Mila K. Orlova")
  })
})

describe("one first and last name (the owner's ruling, 2026-12-03)", () => {
  const TG: AccountKey = { provider: "telegram", account: "1" }
  const MAIL: AccountKey = { provider: "email", account: "me@pochta.test" }
  const sourcesOf = async (store: MessageStore, provider: string, id: string) =>
    (await store.people.personOf({ provider, id }))?.identities.map((one) => `${one.provider}:${one.id}`).sort()

  it("merges a Telegram contact and a mail sender written in Latin, as a recorded rule merge", async () => {
    const store = await open()
    await store.people.savePeople(TG, [{ id: "11", name: "Анна Рябова" }])
    await store.people.savePeople(MAIL, [{ id: "anna.ryabova@semya.test", name: "Anna Ryabova" }])

    const scan = await store.people.scanMatches({ full: true })

    expect(scan.merged).toMatchObject([{ signal: "same-name" }])
    expect(await sourcesOf(store, "telegram", "11")).toEqual(["email:anna.ryabova@semya.test", "telegram:11"])
    const uid = await uidOf(store, "telegram", "11")
    expect(await store.people.merges(uid)).toMatchObject([{ method: "same-name", by: "rule" }])
  })

  it("merges within one source and reads a short form as its full name", async () => {
    const store = await open()
    await store.people.savePeople(TG, [
      { id: "12", name: "Аня Рябова" },
      { id: "13", name: "Рябова Анна" },
    ])

    await store.people.scanMatches({ full: true })

    expect(await uidOf(store, "telegram", "12")).toBe(await uidOf(store, "telegram", "13"))
  })

  it("merges every namesake, records them as namesakes, and each undo gives a person back exactly", async () => {
    const store = await open()
    await store.people.savePeople(MAX, [{ id: "22", name: "Сергей Волков" }])
    await store.people.savePeople(TG, [{ id: "21", name: "Сергей Волков" }])
    await store.people.savePeople(MAIL, [{ id: "s.volkov@kladovka.test", name: "Sergei Volkov" }])
    const before = [
      await uidOf(store, "max", "22"),
      await uidOf(store, "telegram", "21"),
      await uidOf(store, "email", "s.volkov@kladovka.test"),
    ]

    const scan = await store.people.scanMatches({ full: true })

    expect(scan.merged.map(({ signal }) => signal)).toEqual(["same-name-namesakes", "same-name-namesakes"])
    const kept = await uidOf(store, "telegram", "21")
    expect(await sourcesOf(store, "telegram", "21")).toHaveLength(3)
    const merges = await store.people.merges(kept)
    expect(merges.map(({ method }) => method)).toEqual(["same-name-namesakes", "same-name-namesakes"])

    for (const merge of merges) await store.people.undoMerge(merge.to, merge.from, "owner")

    expect([
      await uidOf(store, "max", "22"),
      await uidOf(store, "telegram", "21"),
      await uidOf(store, "email", "s.volkov@kladovka.test"),
    ]).toEqual(before)
    expect(await sourcesOf(store, "telegram", "21")).toEqual(["telegram:21"])
    const again = await store.people.scanMatches({ full: true })
    expect(again.merged).toEqual([])
    expect(new Set(before).size).toBe(3)
  })

  it("leaves apart a first name alone, a short form of two names, relatives and near names", async () => {
    const store = await open()
    await store.people.savePeople(TG, [
      { id: "23", name: "Анна Рябова" },
      { id: "24", name: "Степан Орлов" },
      { id: "25", name: "Марина" },
      { id: "26", name: "Саша Рябова" },
    ])
    await store.people.savePeople(MAIL, [
      { id: "alisa.ryabova@semya.test", name: "Алиса Рябова" },
      { id: "stepan.belov@kladovka.test", name: "Степан Белов" },
      { id: "marina@kladovka.test", name: "Марина" },
      { id: "aleksandra.ryabova@semya.test", name: "Александра Рябова" },
    ])

    const scan = await store.people.scanMatches({ full: true })

    expect(scan.merged).toEqual([])
  })

  it("reads Alex, Kate and Steve as the one full name they stand for, in either script", async () => {
    const store = await open()
    await store.people.savePeople(TG, [
      { id: "41", name: "Alex Smith" },
      { id: "42", name: "Kate Moss" },
    ])
    await store.people.savePeople(MAIL, [
      { id: "a.smith@one.test", name: "Александр Smith" },
      { id: "k.moss@one.test", name: "Katherine Moss" },
    ])

    await store.people.scanMatches({ full: true })

    expect(await uidOf(store, "telegram", "41")).toBe(await uidOf(store, "email", "a.smith@one.test"))
    expect(await uidOf(store, "telegram", "42")).toBe(await uidOf(store, "email", "k.moss@one.test"))
  })

  it("still joins two namesakes the owner kept apart from a third", async () => {
    const store = await open()
    await store.people.savePeople(TG, [{ id: "51", name: "Ольга Белова" }])
    await store.people.savePeople(MAX, [{ id: "52", name: "Ольга Белова" }])
    await store.people.savePeople(MAIL, [{ id: "olga.belova@one.test", name: "Olga Belova" }])
    for (const other of [
      { provider: "max", id: "52" },
      { provider: "email", id: "olga.belova@one.test" },
    ]) {
      const proposal = await store.people.proposeLink({
        identity: { provider: "telegram", id: "51" },
        with: other,
        signal: "agent",
        by: { bot: "helper" },
      })
      await store.people.decideLink(proposal.id, { confirm: false, by: "owner" })
    }

    await store.people.scanMatches({ full: true })

    const telegram = await uidOf(store, "telegram", "51")
    expect(await uidOf(store, "max", "52")).toBe(await uidOf(store, "email", "olga.belova@one.test"))
    expect(await uidOf(store, "max", "52")).not.toBe(telegram)
  })

  it("joins two company mailboxes of one name, and unmerge parts them", async () => {
    const store = await open()
    await store.people.savePeople(MAIL, [
      { id: "pro@telco.test", name: "Telco Business" },
      { id: "b2b@telco.test", name: "telco business" },
    ])

    await store.people.scanMatches({ full: true })

    const kept = await uidOf(store, "email", "pro@telco.test")
    expect(await uidOf(store, "email", "b2b@telco.test")).toBe(kept)
    const [merge] = await store.people.merges(kept)
    await store.people.undoMerge(merge?.to as string, merge?.from as string, "owner")
    expect(await uidOf(store, "email", "b2b@telco.test")).not.toBe(await uidOf(store, "email", "pro@telco.test"))
  })

  it("never merges a pair the owner rejected", async () => {
    const store = await open()
    await store.people.savePeople(TG, [{ id: "31", name: "Роза Хасанова" }])
    await store.people.savePeople(MAIL, [{ id: "roza.khasanova@dom.test", name: "Роза Хасанова" }])
    const proposal = await store.people.proposeLink({
      identity: { provider: "telegram", id: "31" },
      with: { provider: "email", id: "roza.khasanova@dom.test" },
      signal: "agent",
      by: { bot: "helper" },
      reason: "same name",
    })
    await store.people.decideLink(proposal.id, { confirm: false, by: "owner" })

    const scan = await store.people.scanMatches({ full: true })

    expect(scan.merged).toEqual([])
    expect(scan.skipped).toMatchObject([{ signal: "same-name", reason: "identity.rejected" }])
    expect(await uidOf(store, "telegram", "31")).not.toBe(await uidOf(store, "email", "roza.khasanova@dom.test"))
  })
})
