import { afterEach, expect, it } from "vitest"
import { envelopeOf, recordsFixture, take, upsert } from "../testing/records.js"
import { crmIdentityId } from "./sqlite/crm-ids.js"

const handles: { close(): unknown }[] = []
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close()
})

const LINKEDIN = { provider: "import", account: "linkedin" }

it("lists the people an import made as its account's people, as a people search reads them", async () => {
  const { store } = await recordsFixture(handles)
  await take(
    store,
    envelopeOf(
      [
        upsert("person", "c-1", { name: "Marta Quilez", email: ["marta@acme-test.org", "mq@acme-test.org"] }),
        upsert("person", "c-2", { name: "Oren Dallow" }),
      ],
      { ...LINKEDIN, batch: "linkedin-1" },
    ),
    { account: LINKEDIN.account },
  )
  const marta = await store.records.get({ ...LINKEDIN, type: "person", externalId: "c-1" })

  const people = (await store.people.people("import", { account: "linkedin" })).all()
  expect(people.map(({ name }) => name).sort()).toEqual(["Marta Quilez", "Oren Dallow"])
  expect((await store.people.people("import", { account: "other" })).all()).toEqual([])

  const contact = people.find(({ name }) => name === "Marta Quilez")
  expect(await store.people.personOf({ provider: "import", id: String(contact?.id) })).toMatchObject({
    uid: marta?.entity?.slice("person:".length),
  })
  for (const address of ["marta@acme-test.org", "mq@acme-test.org"])
    expect(await store.people.personOf({ provider: "email", id: address })).toMatchObject({
      uid: marta?.entity?.slice("person:".length),
    })
})

it("lists a CRM account's contacts, which no chat or mail recorded as seen, under that account only", async () => {
  const { store, sql } = await recordsFixture(handles)
  const key = { provider: "hubspot", account: "portal-1" }
  const db = sql()
  db.prepare("INSERT INTO accounts (provider, external_id, created_at, updated_at) VALUES (?, ?, 1, 1)").run(
    key.provider,
    key.account,
  )
  db.prepare(
    "INSERT INTO identities (provider, external_id, name, created_at, updated_at) VALUES (?, ?, 'Lina Sorvo', 1, 1)",
  ).run(key.provider, crmIdentityId(key, "5"))
  expect((await store.people.people("hubspot", { account: "portal-1" })).all().map(({ name }) => name)).toEqual([
    "Lina Sorvo",
  ])
  expect((await store.people.people("hubspot", { account: "portal-2" })).all()).toEqual([])
})
