import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseLucene } from "@wirecat/cli-base/query"
import { afterEach, describe, expect, it } from "vitest"
import { openCache } from "./open.js"
import { type MessageStore, openStore } from "./store.js"

const stores: MessageStore[] = []
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
})

const setup = async () => {
  const path = join(mkdtempSync(join(tmpdir(), "owner-profile-")), "store.db")
  const store = await openStore({ path })
  stores.push(store)
  const sql = async (query: string, ...params: unknown[]) => {
    const database = await openCache(path)
    try {
      return database.prepare(query).run(...(params as never[]))
    } finally {
      database.close()
    }
  }
  return { store, sql, path }
}

const IMPORT = { provider: "import", account: "northwind-docs" }
const deck = {
  kind: "file",
  bytes: new TextEncoder().encode("%PDF-1.4 synthetic company deck"),
  read: "extracted",
  text: "Northwind builds harbour sensors",
  title: "Company deck",
  by: "owner",
} as const

describe("the owner's profile", () => {
  it("answers on a fresh store: the owner's row, nothing told, no own company", async () => {
    const { store } = await setup()
    const profile = await store.knowledge.ownerProfile()
    expect(profile).toEqual({
      person: expect.objectContaining({ ref: expect.stringMatching(/^person:\d+$/), identities: [] }),
      about: null,
      files: [],
      folders: [],
      companies: [],
    })
  })

  it("gathers the about texts, files, folders, domains and the owner's role in each own company", async () => {
    const { store, sql } = await setup()
    const me = (await store.knowledge.ownerProfile()).person.ref
    await store.notes.addNote({ text: "Met the harbour board", about: [me] })
    const bio = await store.notes.addNote({ text: "Founder of Northwind", about: [me], role: "profile" })
    const northwind = await store.knowledge.addOrganization({ kind: "company", name: "Northwind", scope: "work" })
    await store.knowledge.addOrganization({ kind: "company", name: "Acme Test", scope: "work" })
    await store.knowledge.setOwnOrganization(northwind.ref, true)
    await store.notes.addLink({
      from: me,
      to: northwind.ref,
      kind: "member-of",
      role: "founder",
      position: "CEO",
      by: "owner",
    })
    const company = await store.notes.addNote({ text: "We build sensors", about: [northwind.ref], role: "profile" })
    // The source is linked plain first; the owner's later word gives the same link its role.
    const saved = await store.notes.saveAddedSource({ ...deck, subjects: [northwind.ref] })
    await store.notes.saveAddedSource({ ...deck, subjects: [northwind.ref], role: "profile" })
    await sql(
      "INSERT INTO identities (provider, external_id, created_at, updated_at) VALUES ('domain', 'northwind.example', 1, 1)",
    )
    await sql(
      "INSERT INTO organization_identities (identity_id, organization_id, method, author, created_at, updated_at) " +
        "SELECT id, ?, 'owner', 'owner', 1, 1 FROM identities WHERE provider = 'domain'",
      Number(northwind.id),
    )
    const account = await store.accounts.saveAccount(IMPORT, { name: "Northwind docs" })
    await store.accounts.setPath(IMPORT, "/home/noor/Docs/Northwind")
    await store.notes.addLink({
      from: `folder:${account}`,
      to: northwind.ref,
      kind: "about",
      role: "profile",
      by: "owner",
    })

    const roles = (await store.notes.links({ from: saved.note.ref })).map(({ kind, role }) => [kind, role])
    expect(roles).toEqual([["about", "profile"]])
    const proposed = await store.notes.addNote({ text: "Written by an agent" })
    await store.notes.addLink({ from: proposed.ref, to: me, kind: "about", role: "profile", confirmed: false })

    const profile = await store.knowledge.ownerProfile()
    expect(profile.about).toEqual({
      ref: bio.ref,
      text: "Founder of Northwind",
      revision: 1,
      updatedAt: expect.any(String),
    })
    expect(profile.files).toEqual([])
    expect(profile.companies).toEqual([
      {
        ref: northwind.ref,
        name: "Northwind",
        ownBy: "owner",
        domains: ["northwind.example"],
        role: "founder",
        position: "CEO",
        about: expect.objectContaining({ ref: company.ref, text: "We build sensors" }),
        files: [{ ref: saved.note.ref, title: "Company deck", kept: "text" }],
        folders: [
          {
            source: "import:northwind-docs",
            path: "/home/noor/Docs/Northwind",
            documents: 0,
            importedAt: expect.any(String),
          },
        ],
      },
    ])
  })

  it("leaves an organization the owner says is not own out, whatever a CRM says", async () => {
    const { store } = await setup()
    const acme = await store.knowledge.addOrganization({ kind: "company", name: "Acme Test" })
    await store.knowledge.setOwnOrganization(acme.ref, false)
    expect((await store.knowledge.ownerProfile()).companies).toEqual([])
    expect(await store.knowledge.organizations(parseLucene("own:false"))).toEqual([
      expect.objectContaining({ ref: acme.ref, own: false, ownBy: "owner" }),
    ])
    expect(await store.knowledge.organizations(parseLucene("own:true"))).toEqual([])
  })
})

describe("an account's organization", () => {
  it("makes the account work, and taking the organization away keeps the scope", async () => {
    const { store } = await setup()
    const northwind = await store.knowledge.addOrganization({ kind: "company", name: "Northwind" })
    await store.accounts.saveAccount(IMPORT, { name: null })
    expect(await store.accounts.setOrganization(IMPORT, northwind.ref)).toEqual(
      expect.objectContaining({ scope: "work", organization: northwind.ref }),
    )
    expect(await store.accounts.setOrganization(IMPORT, null)).toEqual(
      expect.objectContaining({ scope: "work", organization: null }),
    )
    expect(await store.accounts.setOrganization(IMPORT, northwind.id, "personal")).toEqual(
      expect.objectContaining({ scope: "personal", organization: northwind.ref }),
    )
    await expect(store.accounts.setOrganization(IMPORT, "organization:999")).rejects.toMatchObject({
      code: "not_found",
    })
  })
})

describe("an account's path", () => {
  it("writes and forgets settings.path alone, and starts from {} over settings that are not an object", async () => {
    const { store, sql, path } = await setup()
    const account = await store.accounts.saveAccount(IMPORT, { name: null })
    const read = async () => {
      const database = await openCache(path)
      try {
        return JSON.parse(String(database.prepare("SELECT settings FROM accounts WHERE id = ?").get(account)?.settings))
      } finally {
        database.close()
      }
    }
    await sql(`UPDATE accounts SET settings = '{"format":"markdown","movedFrom":{"id":1}}' WHERE id = ?`, account)
    await store.accounts.setPath(IMPORT, "/home/noor/Docs")
    await store.accounts.setPath(IMPORT, "/home/noor/Docs/Northwind")
    expect(await read()).toEqual({ format: "markdown", movedFrom: { id: 1 }, path: "/home/noor/Docs/Northwind" })
    await store.accounts.setPath(IMPORT, null)
    expect(await read()).toEqual({ format: "markdown", movedFrom: { id: 1 } })
    await sql(`UPDATE accounts SET settings = '[1]' WHERE id = ?`, account)
    await store.accounts.setPath(IMPORT, "/home/noor/Docs")
    expect(await read()).toEqual({ path: "/home/noor/Docs" })
    await expect(store.accounts.setPath({ provider: "import", account: "missing" }, "/x")).rejects.toMatchObject({
      code: "not_found",
    })
  })
})

describe("the owner's own writes", () => {
  it("renames the owner, even on a fresh store", async () => {
    const { store } = await setup()
    const me = (await store.knowledge.ownerProfile()).person.ref
    expect(await store.knowledge.renameOwner("  Noor Haddad ")).toEqual({ ref: me, name: "Noor Haddad" })
    expect((await store.knowledge.ownerProfile()).person).toMatchObject({ ref: me, name: "Noor Haddad" })
    await expect(store.knowledge.renameOwner(" ")).rejects.toMatchObject({ code: "validation_error" })
  })

  it("finds the company by an address at its domain before its name, and makes none twice", async () => {
    const { store, sql } = await setup()
    const byMail = await store.knowledge.addOrganization({ kind: "company", name: "acme-test.org" })
    await store.knowledge.addOrganization({ kind: "company", name: "Acme Test" })
    await sql(
      "INSERT INTO identities (provider, external_id, created_at, updated_at) VALUES ('email', 'bob@acme-test.org', 1, 1)",
    )
    await sql(
      "INSERT INTO organization_identities (identity_id, organization_id, method, author, created_at, updated_at) " +
        "SELECT id, ?, 'domain', 'rules', 1, 1 FROM identities WHERE external_id = 'bob@acme-test.org'",
      Number(byMail.id),
    )

    expect(await store.knowledge.addOwnCompany({ name: "Acme Test", domains: ["https://www.Acme-Test.org/"] })).toEqual(
      {
        ref: byMail.ref,
        created: false,
      },
    )
    expect((await store.knowledge.ownerProfile()).companies).toEqual([
      expect.objectContaining({ ref: byMail.ref, ownBy: "owner", domains: ["acme-test.org"] }),
    ])
    expect(await store.knowledge.addOwnCompany({ name: "Other name", domains: ["acme-test.org"] })).toEqual({
      ref: byMail.ref,
      created: false,
    })
  })

  it("marks the one of that name, makes a work company when none, and refuses two", async () => {
    const { store } = await setup()
    const northwind = await store.knowledge.addOrganization({ kind: "company", name: "Northwind" })
    expect(await store.knowledge.addOwnCompany({ name: "northwind" })).toEqual({ ref: northwind.ref, created: false })

    const made = await store.knowledge.addOwnCompany({ name: "Harbour Labs", domains: ["harbour-labs.example"] })
    expect(made.created).toBe(true)
    expect(await store.knowledge.organizations(parseLucene(`id:${made.ref.split(":")[1]}`))).toEqual([
      expect.objectContaining({ kind: "company", scope: "work", own: true, ownBy: "owner" }),
    ])

    await store.knowledge.addOrganization({ kind: "company", name: "Twin Co" })
    await store.knowledge.addOrganization({ kind: "company", name: "Twin Co" })
    await expect(store.knowledge.addOwnCompany({ name: "Twin Co" })).rejects.toMatchObject({
      details: { reason: "organization.ambiguous", candidates: [expect.any(String), expect.any(String)] },
    })
  })

  it("refuses free mail and a domain another organization holds, and writes nothing then", async () => {
    const { store } = await setup()
    const acme = await store.knowledge.addOrganization({ kind: "company", name: "Acme Test" })
    const northwind = await store.knowledge.addOrganization({ kind: "company", name: "Northwind" })
    await store.knowledge.addOrganizationDomains(acme.ref, ["acme-test.org"])

    await expect(store.knowledge.addOwnCompany({ name: "Fresh Co", domains: ["gmail.com"] })).rejects.toMatchObject({
      details: { reason: "organization.domain-free-mail" },
    })
    await expect(store.knowledge.addOwnCompany({ name: "Fresh Co", domains: ["not a domain"] })).rejects.toMatchObject({
      details: { reason: "organization.domain-invalid" },
    })
    expect(await store.knowledge.organizations(parseLucene("name:Fresh*"))).toEqual([])

    await expect(
      store.knowledge.addOrganizationDomains(northwind.ref, ["northwind.example", "acme-test.org"]),
    ).rejects.toMatchObject({
      code: "conflict",
      details: { reason: "organization.domain-held", organization: acme.ref },
    })
    expect(await store.knowledge.addOrganizationDomains(northwind.ref, ["northwind.example"])).toEqual({
      ref: northwind.ref,
      domains: ["northwind.example"],
    })
    await expect(store.knowledge.addOrganizationDomains("organization:999", ["x.example"])).rejects.toMatchObject({
      code: "not_found",
    })
  })

  it("takes a domain back from a company, skips one it does not hold, and frees it for another", async () => {
    const { store, sql } = await setup()
    const acme = await store.knowledge.addOrganization({ kind: "company", name: "Acme Test" })
    const northwind = await store.knowledge.addOrganization({ kind: "company", name: "Northwind" })
    await store.knowledge.addOrganizationDomains(acme.ref, ["acme-test.org", "acme-test.net"])

    expect(await store.knowledge.removeOrganizationDomains(acme.ref, ["WWW.Acme-Test.org", "other.example"])).toEqual({
      ref: acme.ref,
      domains: ["acme-test.net"],
    })
    expect(await store.knowledge.addOrganizationDomains(northwind.ref, ["acme-test.org"])).toEqual({
      ref: northwind.ref,
      domains: ["acme-test.org"],
    })
    await sql(
      "INSERT INTO identities (provider, external_id, created_at, updated_at) VALUES ('domain', 'gmail.com', 1, 1)",
    )
    await sql(
      "INSERT INTO organization_identities (identity_id, organization_id, method, author, created_at, updated_at) " +
        "SELECT id, ?, 'owner', 'owner', 1, 1 FROM identities WHERE provider = 'domain' AND external_id = 'gmail.com'",
      Number(acme.id),
    )
    expect(await store.knowledge.removeOrganizationDomains(acme.ref, ["gmail.com"])).toEqual({
      ref: acme.ref,
      domains: ["acme-test.net"],
    })
    await expect(store.knowledge.removeOrganizationDomains("organization:999", ["x.example"])).rejects.toMatchObject({
      code: "not_found",
      details: { reason: "organization.not-found" },
    })
  })

  it("keeps the registrable domain and finds a company by an address at its subdomain", async () => {
    const { store, sql } = await setup()
    const byMail = await store.knowledge.addOrganization({ kind: "company", name: "mail.northwind.example" })
    await sql(
      "INSERT INTO identities (provider, external_id, created_at, updated_at) VALUES ('email', 'bot@mail.northwind.example', 1, 1)",
    )
    await sql(
      "INSERT INTO organization_identities (identity_id, organization_id, method, author, created_at, updated_at) " +
        "SELECT id, ?, 'domain', 'rules', 1, 1 FROM identities WHERE external_id = 'bot@mail.northwind.example'",
      Number(byMail.id),
    )
    expect(
      await store.knowledge.addOwnCompany({ name: "Northwind", domains: ["App.Northwind.example:8080/x"] }),
    ).toEqual({
      ref: byMail.ref,
      created: false,
    })
    expect(await store.knowledge.addOrganizationDomains(byMail.ref, ["münchen.example."])).toEqual({
      ref: byMail.ref,
      domains: ["northwind.example", "xn--mnchen-3ya.example"],
    })
    await expect(store.knowledge.addOrganizationDomains(byMail.ref, ["co.uk"])).rejects.toMatchObject({
      details: { reason: "organization.domain-invalid" },
    })
  })

  it("matches a name only to a company, never a team or a family", async () => {
    const { store } = await setup()
    await store.knowledge.addOrganization({ kind: "team", name: "Northwind" })
    expect(await store.knowledge.addOwnCompany({ name: "Northwind" })).toMatchObject({ created: true })
  })
})
