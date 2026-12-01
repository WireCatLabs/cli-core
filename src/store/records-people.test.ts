import { afterEach, expect, it } from "vitest"
import { envelopeOf, recordsFixture, take, upsert } from "../testing/records.js"

const handles: { close(): unknown }[] = []
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close()
})

const LINKEDIN = { provider: "import", account: "linkedin" }

it("lists the people of an import's live person records as its account's people, as a people search reads them", async () => {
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

  await take(
    store,
    envelopeOf([{ key: "gone-c-2", type: "person", external_id: "c-2", operation: "delete" }], {
      ...LINKEDIN,
      batch: "linkedin-2",
    }),
    { account: LINKEDIN.account },
  )
  expect((await store.people.people("import", { account: "linkedin" })).all().map(({ name }) => name)).toEqual([
    "Marta Quilez",
  ])
})
