import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import type { CacheDatabase } from "../store/driver.js"
import { openCache } from "../store/open.js"
import { crmSettingKey, saveCrmSetting } from "../store/sqlite/crm-settings.js"
import { type MessageStore, openStore } from "../store/store.js"
import { syncCrm } from "./index.js"
import type { CrmSource } from "./source.js"
import { exampleDeal, fakeCrmSource } from "./testing/index.js"

const handles: { close(): unknown }[] = []
afterEach(async () => {
  for (const one of handles.splice(0)) await one.close()
})

const PORTAL = { provider: "example-crm", account: "portal" }
const USERS = [
  { externalId: "7", name: "Me At Work" },
  { externalId: "8", name: "A Colleague" },
]

const opened = async (): Promise<{ store: MessageStore; db: CacheDatabase }> => {
  const path = join(mkdtempSync(join(tmpdir(), "crm-owner-link-")), "store.db")
  const store = await openStore({ path })
  handles.push(store)
  await store.accounts.registerProvider({ name: PORTAL.provider, kind: "crm", aliases: [], command: "example" })
  const db = await openCache(path)
  handles.push(db)
  return { store, db }
}

const portal = (signedIn: { self?: string; signedInUser?: string | Error }): CrmSource => {
  const source = fakeCrmSource(signedIn.self === undefined ? {} : { self: signedIn.self })
  source.put("person", { externalId: "p1", name: "Client One" })
  source.put("person", { externalId: "p2", name: "Client Two" })
  source.put("deal", exampleDeal("d1", { assignee: "7", people: [{ externalId: "p1", role: "contact" }] }))
  source.put("deal", exampleDeal("d2", { assignee: "8", people: [{ externalId: "p2", role: "contact" }] }))
  const signedInUser = signedIn.signedInUser
  return Object.assign(source, {
    users: async () => USERS,
    ...(signedInUser === undefined
      ? {}
      : {
          signedInUser: async () => {
            if (signedInUser instanceof Error) throw signedInUser
            return signedInUser
          },
        }),
  })
}

const kinds = async (store: MessageStore) =>
  new Map((await store.people.list({ limit: 100, kind: "all" })).items.map((one) => [one.name, one.kind]))

const ownerHas = async (store: MessageStore, user: string) =>
  (await store.people.personOf({ provider: PORTAL.provider, id: `portal/user/${user}` }))?.uid ===
  (await store.people.owner())?.uid

it("**makes the CRM user a sync signs in as the owner**, so the contacts of the owner's deals are theirs", async () => {
  const { store } = await opened()
  await syncCrm(portal({ self: "7" }), store, PORTAL)

  expect(await ownerHas(store, "7")).toBe(true)
  expect(await ownerHas(store, "8")).toBe(false)
  expect((await kinds(store)).get("Client One")).toBe("person")
  expect((await kinds(store)).get("Client Two")).toBe("stranger")
})

it("**links the token's user of a source that copies whole**, such as Attio's workspace member", async () => {
  const { store } = await opened()
  await syncCrm(portal({ signedInUser: "7" }), store, PORTAL)

  expect(await ownerHas(store, "7")).toBe(true)
  expect((await kinds(store)).get("Client One")).toBe("person")
  expect((await kinds(store)).get("Client Two")).toBe("stranger")
})

it("**makes no link with owner-link off**, for a shared or service account", async () => {
  const { store, db } = await opened()
  saveCrmSetting(db, crmSettingKey(PORTAL, "owner-link"), "off", 1)
  await syncCrm(portal({ self: "7" }), store, PORTAL)

  expect(await ownerHas(store, "7")).toBe(false)
  expect((await kinds(store)).get("Client One")).toBe("stranger")
})

it("**links once over re-syncs** and never over the owner's undo", async () => {
  const { store } = await opened()
  const source = portal({ self: "7" })
  await syncCrm(source, store, PORTAL)
  const owner = (await store.people.owner())?.uid as string
  const merges = await store.people.merges(owner)
  expect(merges).toHaveLength(1)
  await syncCrm(source, store, PORTAL, { rescan: true })
  expect(await store.people.merges(owner)).toEqual(merges)

  const [merge] = merges
  await store.people.undoMerge(merge?.to as string, merge?.from as string, "owner")
  await syncCrm(source, store, PORTAL, { rescan: true })
  expect(await ownerHas(store, "7")).toBe(false)
  expect((await kinds(store)).get("Client One")).toBe("stranger")
})

it("**only proposes a CRM user already on a person under another name**, a colleague whose sign-in this is", async () => {
  const { store, db } = await opened()
  const MAIL = { provider: "email", account: "me@example.test" }
  await store.people.savePeople({ provider: "telegram", account: "1" }, [{ id: "1", name: "Owner Self" }])
  await store.people.linkToOwner({ provider: "telegram", id: "1" })
  saveCrmSetting(db, crmSettingKey(PORTAL, "owner-link"), "off", 1)
  await syncCrm(portal({ self: "8" }), store, PORTAL)
  await store.people.savePeople(MAIL, [{ id: "dana@example.test", name: "A Colleague" }])
  await store.people.linkIdentities(
    { provider: PORTAL.provider, id: "portal/user/8" },
    { provider: "email", id: "dana@example.test" },
    { method: "manual", by: "owner" },
  )
  saveCrmSetting(db, crmSettingKey(PORTAL, "owner-link"), "on", 2)
  await syncCrm(portal({ self: "8" }), store, PORTAL, { rescan: true })
  await syncCrm(portal({ self: "8" }), store, PORTAL, { rescan: true })

  expect(await ownerHas(store, "8")).toBe(false)
  const proposals = await store.people.linkProposals({ limit: 10, offset: 0 })
  expect(proposals.items.filter(({ signal }) => signal === "account")).toHaveLength(1)
})

it("**merges a CRM user under the owner's own name**, whatever else its person holds", async () => {
  const { store, db } = await opened()
  await store.people.savePeople({ provider: "telegram", account: "1" }, [{ id: "1", name: "Me At Work" }])
  await store.people.linkToOwner({ provider: "telegram", id: "1" })
  saveCrmSetting(db, crmSettingKey(PORTAL, "owner-link"), "off", 1)
  await syncCrm(portal({ self: "7" }), store, PORTAL)
  await store.people.savePeople({ provider: "email", account: "me@example.test" }, [
    { id: "work@example.test", name: "Me At Work" },
  ])
  await store.people.linkIdentities(
    { provider: PORTAL.provider, id: "portal/user/7" },
    { provider: "email", id: "work@example.test" },
    { method: "manual", by: "owner" },
  )
  saveCrmSetting(db, crmSettingKey(PORTAL, "owner-link"), "on", 2)
  await syncCrm(portal({ self: "7" }), store, PORTAL, { rescan: true })

  expect(await ownerHas(store, "7")).toBe(true)
})

it("**copies on when the CRM will not say who signed in**, and says no user was linked", async () => {
  const { store } = await opened()
  const report = await syncCrm(portal({ signedInUser: new Error("who am I failed") }), store, PORTAL)

  expect(report.complete).toBe(true)
  expect(await ownerHas(store, "7")).toBe(false)
  expect(report.issues.map(({ message }) => message).join("\n")).toContain("no CRM user is linked to you")
})
