import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { proposalRegistry } from "../services/proposals/registry.js"
import { openCache } from "./open.js"
import type { StoreContext } from "./sqlite/open.js"
import { organizationsStoreOver } from "./sqlite/organizations.js"
import { type MessageStore, openStore } from "./store.js"

const stores: MessageStore[] = []
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
})

const B24 = { provider: "example-crm", account: "portal-a" }
const HUB = { provider: "other-crm", account: "portal-b" }

const setup = async () => {
  const path = join(mkdtempSync(join(tmpdir(), "organization-matching-")), "store.db")
  const store = await openStore({ path })
  stores.push(store)
  const rows = async (query: string, ...params: unknown[]) => {
    const database = await openCache(path)
    try {
      return database.prepare(query).all(...(params as never[])) as Record<string, unknown>[]
    } finally {
      database.close()
    }
  }
  const live = async () =>
    (await rows("SELECT id, name FROM organizations WHERE deleted_at IS NULL ORDER BY id")).map((row) => row.name)
  const entityOf = async (account: string, externalId: string) =>
    (
      await rows(
        "SELECT r.entity_id FROM records r JOIN accounts a ON a.id = r.account_id WHERE a.external_id = ? " +
          "AND r.type = 'organization' AND r.external_id = ?",
        account,
        externalId,
      )
    )[0]?.entity_id
  return { store, rows, live, entityOf }
}

describe("organizations across sources (NEED-2964)", () => {
  it("merges two CRM companies that share a website domain, keeps the oldest, and a re-sync keeps them one", async () => {
    const { store, live, entityOf } = await setup()
    await store.crm.saveOrganizations(B24, [{ externalId: "1", name: "Acme Ltd", emails: ["sales@acme-test.org"] }])
    await store.crm.saveOrganizations(HUB, [{ externalId: "9", name: "ACME", website: "https://www.acme-test.org/" }])
    const matched = await store.knowledge.matchOrganizations()
    expect(matched.merged).toEqual([
      expect.objectContaining({
        method: "domain",
        reason: "both hold acme-test.org",
        author: "rules",
        mergedName: "ACME",
      }),
    ])
    expect(await live()).toEqual(["Acme Ltd"])
    await store.crm.saveOrganizations(HUB, [{ externalId: "9", name: "ACME", website: "https://www.acme-test.org/" }])
    expect(await store.knowledge.matchOrganizations()).toEqual({ merged: [], proposed: [] })
    expect(await live()).toEqual(["Acme Ltd"])
    expect(await entityOf("portal-b", "9")).toBe(await entityOf("portal-a", "1"))
  })

  it("never takes a CRM's own page or a free mail address for the company's domain", async () => {
    const { store, live } = await setup()
    await store.crm.saveOrganizations(B24, [
      { externalId: "1", name: "Acme", url: "https://portal.example-crm.test/crm/company/details/1/" },
      { externalId: "2", name: "Globex", url: "https://portal.example-crm.test/crm/company/details/2/" },
    ])
    await store.crm.saveOrganizations(HUB, [{ externalId: "9", name: "Initech", emails: ["initech@gmail.com"] }])
    await store.crm.saveOrganizations(HUB, [{ externalId: "8", name: "Umbrella", emails: ["umbrella@gmail.com"] }])
    expect(await store.knowledge.matchOrganizations()).toEqual({ merged: [], proposed: [] })
    expect(await live()).toEqual(["Acme", "Globex", "Initech", "Umbrella"])
  })

  it("undoes an automatic merge exactly, and no rule merges or proposes that pair again", async () => {
    const { store, live, entityOf } = await setup()
    await store.crm.saveOrganizations(B24, [{ externalId: "1", name: "Acme", website: "acme-test.org" }])
    await store.crm.saveOrganizations(HUB, [{ externalId: "9", name: "Acme Holding", website: "acme-test.org" }])
    const [merge] = (await store.knowledge.matchOrganizations()).merged
    const kept = await entityOf("portal-a", "1")
    expect(await store.knowledge.organizationMerges(String(merge?.merged))).toEqual([
      expect.objectContaining({ organization: `organization:${kept}`, method: "domain", undoneAt: null }),
    ])
    await expect(
      store.knowledge.unmergeOrganization(String(merge?.merged), { bot: "helper", reason: "looks wrong" }),
    ).rejects.toMatchObject({ code: "permission_error" })
    const undone = await store.knowledge.unmergeOrganization(String(merge?.merged), "owner")
    expect(undone.undoneAt).not.toBeNull()
    expect(await live()).toEqual(["Acme", "Acme Holding"])
    expect(`organization:${await entityOf("portal-b", "9")}`).toBe(merge?.merged)
    await store.crm.saveOrganizations(HUB, [{ externalId: "9", name: "Acme Holding", website: "acme-test.org" }])
    expect(await store.knowledge.matchOrganizations()).toEqual({ merged: [], proposed: [] })
    expect(await live()).toEqual(["Acme", "Acme Holding"])
  })

  it("proposes, never merges, two companies of one CRM account that share a domain", async () => {
    const { store, live } = await setup()
    await store.crm.saveOrganizations(B24, [
      { externalId: "1", name: "Acme North", website: "acme-test.org" },
      { externalId: "2", name: "Acme South", website: "acme-test.org" },
    ])
    const matched = await store.knowledge.matchOrganizations()
    expect(matched.merged).toEqual([])
    expect(matched.proposed).toHaveLength(1)
    expect(matched.proposed[0]?.reason).toContain("one CRM account holds both")
    expect(await live()).toEqual(["Acme North", "Acme South"])
  })

  it("merges a same-name pair that shares a contact, and one that shares a phone", async () => {
    const { store, live } = await setup()
    await store.crm.saveOrganizations(B24, [
      { externalId: "1", name: "Acme Test LLC" },
      { externalId: "2", name: "Globex", phones: ["+34 600 000 001"] },
    ])
    await store.crm.saveOrganizations(HUB, [
      { externalId: "9", name: "acme test" },
      { externalId: "8", name: "GLOBEX Inc.", phones: ["+34600000001"] },
    ])
    await store.crm.savePeople(B24, [
      { externalId: "5", name: "Alice Example", email: "alice@acme-mail.test", organizations: [{ externalId: "1" }] },
    ])
    await store.crm.savePeople(HUB, [
      { externalId: "7", name: "Alice Example", email: "alice@acme-mail.test", organizations: [{ externalId: "9" }] },
    ])
    const matched = await store.knowledge.matchOrganizations()
    expect(matched.merged.map(({ method }) => method).sort()).toEqual(["name+person", "name+phone"])
    expect(matched.proposed).toEqual([])
    expect(await live()).toEqual(["Acme Test LLC", "Globex"])
  })

  it("proposes a same-name pair with nothing else in common; the owner's no keeps it apart, his yes merges", async () => {
    const { store, live } = await setup()
    await store.crm.saveOrganizations(B24, [
      { externalId: "1", name: "Acme" },
      { externalId: "2", name: "Initech" },
    ])
    await store.crm.saveOrganizations(HUB, [
      { externalId: "9", name: "ACME Ltd" },
      { externalId: "8", name: "Initech" },
    ])
    const matched = await store.knowledge.matchOrganizations()
    expect(matched.merged).toEqual([])
    expect(matched.proposed).toHaveLength(2)
    const registry = proposalRegistry(store)
    const { items } = await registry.list({ kinds: ["organization_merge"], limit: 10, offset: 0 })
    expect(items).toHaveLength(2)
    const acme = items.find((row) => row.reason?.includes('"acme"'))
    const initech = items.find((row) => row.reason?.includes('"initech"'))
    await expect(store.proposedActions.approve(String(acme?.id), "owner")).rejects.toMatchObject({
      details: { reason: "organization-merge.dedicated-review" },
    })
    const agent = await registry.decide([String(acme?.id)], { confirm: true, by: { bot: "helper", reason: "same" } })
    expect(agent.decided).toEqual([])
    await registry.decide([String(acme?.id)], { confirm: false, by: "owner", reason: "two companies" })
    await registry.decide([String(initech?.id)], { confirm: true, by: "owner" })
    expect(await live()).toEqual(["Acme", "Initech", "ACME Ltd"])
    expect(await store.knowledge.matchOrganizations()).toEqual({ merged: [], proposed: [] })
  })

  it("does not count the owner, a deal's owner or own staff as a shared person", async () => {
    const { store } = await setup()
    await store.crm.saveOrganizations(B24, [{ externalId: "1", name: "Acme" }])
    await store.crm.saveOrganizations(HUB, [{ externalId: "9", name: "Acme" }])
    const own = await store.knowledge.addOrganization({ name: "Northwind", kind: "company" })
    await store.knowledge.setOwnOrganization(own.ref, true)
    await store.crm.savePeople(B24, [
      { externalId: "5", name: "Sam Seller", email: "sam@northwind-test.org", organizations: [{ externalId: "1" }] },
    ])
    await store.crm.savePeople(HUB, [
      { externalId: "7", name: "Sam Seller", email: "sam@northwind-test.org", organizations: [{ externalId: "9" }] },
    ])
    const [sam] = (await store.people.list({ query: "Sam Seller", kind: "all", limit: 1 })).items
    await store.knowledge.relate(null, {
      by: "owner",
      from: String(sam?.person),
      to: own.ref,
      kind: "member-of",
      role: "employee",
    })
    const matched = await store.knowledge.matchOrganizations()
    expect(matched.merged).toEqual([])
    expect(matched.proposed).toHaveLength(1)
  })

  it("brings the owner's own mark to the kept company, and takes it back on undo", async () => {
    const { store, rows } = await setup()
    await store.crm.saveOrganizations(B24, [
      { externalId: "1", name: "Northwind Trading", emails: ["hi@northwind-test.org"] },
    ])
    const own = await store.knowledge.addOrganization({ name: "Northwind", kind: "company" })
    await store.knowledge.setOwnOrganization(own.ref, true)
    await store.knowledge.addOrganizationDomains(own.ref, ["northwind-test.org"]).catch(() => undefined)
    const database = await rows("SELECT id FROM organizations WHERE name = 'Northwind Trading'")
    const crm = `organization:${database[0]?.id}`
    const merge = await store.knowledge.mergeOrganizations(crm, own.ref, "owner")
    expect(merge.method).toBe("owner")
    expect((await store.knowledge.ownOrganizations()).map(({ ref, ownBy }) => [ref, ownBy])).toEqual([[crm, "owner"]])
    await store.knowledge.unmergeOrganization(own.ref, "owner")
    expect((await store.knowledge.ownOrganizations()).map(({ ref }) => ref)).toEqual([own.ref])
  })

  it("undoes chained merges newest first", async () => {
    const { store } = await setup()
    const [a, b, c] = await Promise.all(
      ["Alpha", "Beta", "Gamma"].map((name) => store.knowledge.addOrganization({ name, kind: "company" })),
    )
    await store.knowledge.mergeOrganizations(String(b?.ref), String(a?.ref), "owner")
    await store.knowledge.mergeOrganizations(String(c?.ref), String(b?.ref), "owner")
    await expect(store.knowledge.unmergeOrganization(String(a?.ref), "owner")).rejects.toMatchObject({
      details: { reason: "organization.merge-newer" },
    })
    await store.knowledge.unmergeOrganization(String(b?.ref), "owner")
    await store.knowledge.unmergeOrganization(String(a?.ref), "owner")
    expect((await store.knowledge.organizations()).map(({ name }) => name)).toEqual(["Alpha", "Beta", "Gamma"])
  })

  it("never takes a social page or a hosted site for a company's website", async () => {
    const { store } = await setup()
    await store.crm.saveOrganizations(B24, [
      { externalId: "1", name: "Acme", website: "https://www.facebook.com/acme" },
    ])
    await store.crm.saveOrganizations(HUB, [
      { externalId: "9", name: "Globex", website: "https://facebook.com/globex" },
      { externalId: "8", name: "Initech", emails: ["hello@linkedin.com"] },
    ])
    expect(await store.knowledge.matchOrganizations()).toEqual({ merged: [], proposed: [] })
  })

  it("keeps a pair the owner told apart apart, even after one of them is merged into a third", async () => {
    const { store, live } = await setup()
    const zeta = await store.knowledge.addOrganization({ name: "Zeta", kind: "company" })
    await store.knowledge.addOrganizationDomains(zeta.ref, ["zeta-test.org"])
    await store.crm.saveOrganizations(B24, [{ externalId: "1", name: "Acme", website: "acme-test.org" }])
    await store.crm.saveOrganizations(HUB, [{ externalId: "9", name: "Acme Holding", website: "acme-test.org" }])
    const [merge] = (await store.knowledge.matchOrganizations()).merged
    await store.knowledge.unmergeOrganization(String(merge?.merged), "owner")
    await store.crm.saveOrganizations(B24, [
      { externalId: "1", name: "Acme", website: "acme-test.org", emails: ["sales@zeta-test.org"] },
    ])
    expect((await store.knowledge.matchOrganizations()).merged.map(({ organization }) => organization)).toEqual([
      zeta.ref,
    ])
    await store.knowledge.matchOrganizations()
    expect(await live()).toEqual(["Zeta", "Acme Holding"])
  })

  it("merges two same-name copies that share a contact even when an older one of that name shares nothing", async () => {
    const { store, live } = await setup()
    await store.knowledge.addOrganization({ name: "Acme", kind: "company" })
    await store.crm.saveOrganizations(B24, [{ externalId: "1", name: "Acme" }])
    await store.crm.saveOrganizations(HUB, [{ externalId: "9", name: "ACME" }])
    await store.crm.savePeople(B24, [
      { externalId: "5", name: "Alice Example", email: "alice@acme-mail.test", organizations: [{ externalId: "1" }] },
    ])
    await store.crm.savePeople(HUB, [
      { externalId: "7", name: "Alice Example", email: "alice@acme-mail.test", organizations: [{ externalId: "9" }] },
    ])
    const matched = await store.knowledge.matchOrganizations()
    expect(matched.merged.map(({ method }) => method)).toEqual(["name+person"])
    expect(matched.proposed).toHaveLength(1)
    expect(await live()).toEqual(["Acme", "Acme"])
  })

  it("keeps a merged company own while another CRM still flags it, when one CRM drops its flag", async () => {
    const { store } = await setup()
    await store.crm.saveOrganizations(B24, [{ externalId: "1", name: "Northwind", own: true, website: "nw-test.org" }])
    await store.crm.saveOrganizations(HUB, [{ externalId: "9", name: "Northwind", own: true, website: "nw-test.org" }])
    await store.knowledge.matchOrganizations()
    await store.crm.saveOrganizations(B24, [{ externalId: "1", name: "Northwind", own: false, website: "nw-test.org" }])
    expect((await store.knowledge.ownOrganizations()).map(({ name }) => name)).toEqual(["Northwind"])
  })

  it("pages organizations and tells each one's sources, and reads the index for the refs asked", async () => {
    const { store } = await setup()
    await store.crm.saveOrganizations(B24, [{ externalId: "1", name: "Acme", website: "acme-test.org" }])
    await store.crm.saveOrganizations(HUB, [{ externalId: "9", name: "Acme Holding", website: "acme-test.org" }])
    await store.knowledge.addOrganization({ name: "Zeta", kind: "company" })
    await store.knowledge.matchOrganizations()
    const names = async (filter: { limit: number; offset: number }) =>
      (await store.knowledge.organizations(undefined, filter)).map(({ name }) => name)
    expect([...(await names({ limit: 1, offset: 0 })), ...(await names({ limit: 1, offset: 1 }))]).toEqual([
      "Acme",
      "Zeta",
    ])
    const [acme] = await store.knowledge.organizations(undefined, { limit: 1 })
    expect(await store.knowledge.organizationIndex([String(acme?.ref)])).toEqual([
      expect.objectContaining({ name: "Acme", sources: ["example-crm:portal-a", "other-crm:portal-b"] }),
    ])
  })

  it("counts an organization's members through the links of that organization alone", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "organization-index-plan-")), "store.db")
    stores.push(await openStore({ path }))
    const database = await openCache(path)
    const asked: string[] = []
    const spy = new Proxy(database, {
      get: (target, key) =>
        key === "prepare"
          ? (sql: string) => {
              asked.push(sql)
              return target.prepare(sql)
            }
          : Reflect.get(target, key),
    })
    await organizationsStoreOver({ database: spy, now: () => 0 } as unknown as StoreContext).organizationIndex()
    const sql = asked.find((one) => one.includes("FROM organizations o")) as string
    const params = Array.from({ length: (sql.match(/\?/gu) ?? []).length }, () => null)
    const plan = database
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all(...params)
      .map((row) => String(row.detail))
    database.close()
    expect(plan.join(" | ")).toMatch(/SEARCH l USING INDEX links_by_to_type_to_id \(to_type=\? AND to_id=\?\)/u)
  })
})
