import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { CrmItem } from "../domain/crm.js"
import { openCache } from "./open.js"
import { type AccountKey, type MessageStore, openStore } from "./store.js"

const PORTAL: AccountKey = { provider: "example-crm", account: "portal-a" }
const MOBILE = "+79001234567"
const LANDLINE = "+74951234567"

const handles: { close(): unknown }[] = []
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close()
})

let path = ""
const open = async () => {
  path = join(mkdtempSync(join(tmpdir(), "crm-lead-clients-")), "store.db")
  const store = await openStore({ path })
  handles.push(store)
  await store.crm.savePipelines(PORTAL, "lead", [
    { externalId: "0", name: "Leads", stages: [{ externalId: "NEW", name: "New", position: 1, outcome: "open" }] },
  ])
  return store
}

const lead = (externalId: string, more: Partial<CrmItem>): CrmItem => ({
  externalId,
  title: `Request ${externalId}`,
  pipeline: "0",
  stage: "NEW",
  ...more,
})

const callFrom = (store: MessageStore, phone: string) =>
  store.people.savePeople(PORTAL, [{ id: `phone:${phone}`, name: null, phone }])

const personOf = (store: MessageStore, id: string) => store.people.personOf({ provider: PORTAL.provider, id })

describe("a lead without a contact", () => {
  it("is the client a call from its mobile joins, under the lead's name, however many leads the client left", async () => {
    const store = await open()
    await callFrom(store, MOBILE)
    await store.crm.saveItems(PORTAL, "lead", [
      lead("1", { contactName: "Ivan Petrov", contactPhones: ["8 (900) 123-45-67"] }),
      lead("2", { contactName: "Ivan Petrov", contactPhones: [MOBILE] }),
    ])

    await store.people.scanMatches()

    const caller = await personOf(store, `phone:${MOBILE}`)
    expect(caller?.name).toBe("Ivan Petrov")
    expect((await personOf(store, "portal-a/lead/1"))?.uid).toBe(caller?.uid)
    expect((await personOf(store, "portal-a/lead/2"))?.uid).toBe(caller?.uid)
    const database = await openCache(path)
    handles.push(database)
    const linked = database
      .prepare(
        "SELECT count(*) AS n FROM links WHERE from_type = 'lead' AND to_type = 'person' AND role = 'contact' " +
          "AND deleted_at IS NULL",
      )
      .get()
    expect(Number(linked?.n)).toBe(2)
  })

  it("gives up its phones when the CRM deletes it", async () => {
    const store = await open()
    await store.crm.saveItems(PORTAL, "lead", [lead("1", { contactName: "Ivan Petrov", contactPhones: [MOBILE] })])

    await store.crm.remove(PORTAL, "lead", ["1"])

    const database = await openCache(path)
    handles.push(database)
    const kept = database
      .prepare("SELECT phone, json_extract(metadata, '$.phones') AS phones FROM identities WHERE external_id = ?")
      .get("portal-a/lead/1")
    expect(kept).toEqual({ phone: null, phones: null })
  })

  it("joins leads from one mobile only under one name, or none: two names there are a secretary's line", async () => {
    const store = await open()
    await callFrom(store, MOBILE)
    await store.crm.saveItems(PORTAL, "lead", [
      lead("1", { contactName: "Ivan Petrov", contactPhones: [MOBILE] }),
      lead("2", { contactName: "Olga Smirnova", contactPhones: [MOBILE] }),
    ])

    const scan = await store.people.scanMatches()

    expect(scan.merged).toEqual([])
    expect((await personOf(store, `phone:${MOBILE}`))?.name).toBeNull()
  })

  it("joins a client's call to all of their leads, however many there are", async () => {
    const store = await open()
    await callFrom(store, MOBILE)
    const leads = ["1", "2", "3", "4", "5", "6", "7"].map((id) =>
      lead(id, { contactName: id === "7" ? null : "Ivan Petrov", contactPhones: [MOBILE] }),
    )
    await store.crm.saveItems(PORTAL, "lead", leads)

    await store.people.scanMatches()

    const caller = await personOf(store, `phone:${MOBILE}`)
    expect(caller?.name).toBe("Ivan Petrov")
    for (const { externalId } of leads)
      expect((await personOf(store, `portal-a/lead/${externalId}`))?.uid).toBe(caller?.uid)
  })

  it("joins no call on a landline, which a whole office answers", async () => {
    const store = await open()
    await callFrom(store, LANDLINE)
    await store.crm.saveItems(PORTAL, "lead", [
      lead("1", { contactName: "Ivan Petrov", contactPhones: [LANDLINE] }),
      lead("2", { contactName: "Olga Smirnova", contactPhones: [LANDLINE] }),
    ])

    const scan = await store.people.scanMatches()

    expect(scan.merged).toEqual([])
    expect((await personOf(store, `phone:${LANDLINE}`))?.name).toBeNull()
  })

  it("makes no person of a lead that names a contact: the contact is the client", async () => {
    const store = await open()
    await store.crm.saveItems(PORTAL, "lead", [
      lead("1", {
        contactName: "Ivan Petrov",
        contactPhones: [MOBILE],
        people: [{ externalId: "7", role: "contact" }],
      }),
      lead("2", { contactName: "Olga Smirnova" }),
    ])

    expect(await personOf(store, "portal-a/lead/1")).toBeUndefined()
    expect(await personOf(store, "portal-a/lead/2")).toBeUndefined()
  })
})
