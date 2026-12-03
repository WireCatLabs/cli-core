import { afterEach, describe, expect, it } from "vitest"
import { ingest } from "../services/ingest.js"
import { envelopeOf, recordsFixture, SOURCE, type TestStore, upsert } from "../testing/records.js"

const handles: { close(): unknown }[] = []
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close()
})

const person = (id: string) => upsert("person", id, { name: `Person ${id}` })
const people = (...ids: string[]) => ids.map(person)
const range = (count: number) => Array.from({ length: count }, (_, at) => `p${at + 1}`)

const complete = (
  store: TestStore,
  records: unknown[],
  {
    dryRun = false,
    allowDeletions = undefined as number | undefined,
    account = SOURCE.account,
    provider = SOURCE.provider,
  } = {},
) =>
  ingest(store, envelopeOf(records, { account, provider }), {
    account,
    dryRun,
    complete: true,
    ...(allowDeletions === undefined ? {} : { allowDeletions }),
  })

const live = async (store: TestStore, account = SOURCE.account, provider = SOURCE.provider) =>
  (await store.records.list({ provider, account, deleted: false })).items.map((record) => record.externalId).sort()

describe("a complete import", () => {
  it("deletes what the next complete batch no longer lists, and only once", async () => {
    const { store } = await recordsFixture(handles)
    await complete(store, people("a", "b", "c"))

    const second = await complete(store, people("a", "b"))
    expect(second).toMatchObject({ unchanged: 2, deleted: 1, unlisted: 1 })
    expect(second.held).toBeUndefined()
    expect(second.flagged.map(({ key }) => key)).toEqual(["unlisted:person:c"])
    expect(await live(store)).toEqual(["a", "b"])
    expect(await store.records.get({ ...SOURCE, type: "person", externalId: "c" })).toMatchObject({
      deletedAt: expect.any(String),
    })

    const again = await complete(store, people("a", "b"))
    expect(again).toMatchObject({ unchanged: 2, deleted: 0, unlisted: 0 })
  })

  it("brings a record back when a later batch lists it again", async () => {
    const { store } = await recordsFixture(handles)
    await complete(store, people("a", "b", "c"))
    await complete(store, people("a", "b"))

    const back = await complete(store, people("a", "b", "c"))
    expect(back).toMatchObject({ updated: 1, deleted: 0, unlisted: 0 })
    expect(await live(store)).toEqual(["a", "b", "c"])
  })

  it("a batch that is not complete deletes nothing it leaves out", async () => {
    const { store } = await recordsFixture(handles)
    await complete(store, people("a", "b", "c"))

    const partial = await ingest(store, envelopeOf(people("a")), { account: SOURCE.account })
    expect(partial).toMatchObject({ unchanged: 1, deleted: 0 })
    expect(partial.unlisted).toBeUndefined()
    expect(await live(store)).toEqual(["a", "b", "c"])
  })

  it("leaves another account's and another provider's records alone", async () => {
    const { store } = await recordsFixture(handles)
    await complete(store, people("a", "b"))
    await complete(store, people("x"), { account: "other-test" })
    await complete(store, people("y"), { provider: "other-provider" })

    expect(await complete(store, people("a"))).toMatchObject({ unlisted: 1 })
    expect(await live(store)).toEqual(["a"])
    expect(await live(store, "other-test")).toEqual(["x"])
    expect(await live(store, SOURCE.account, "other-provider")).toEqual(["y"])
  })

  it("a dry run reports what it would delete and writes nothing", async () => {
    const { store } = await recordsFixture(handles)
    await complete(store, people("a", "b", "c"))

    const rehearsed = await complete(store, people("a", "b"), { dryRun: true })
    expect(rehearsed).toMatchObject({ dryRun: true, deleted: 1, unlisted: 1 })
    expect(await live(store)).toEqual(["a", "b", "c"])
  })

  it("holds a batch that would delete most of ten or more records, until --allow-deletions covers it", async () => {
    const { store } = await recordsFixture(handles)
    await complete(store, people(...range(10)))

    const held = await complete(store, people("p1", "p2", "p3", "p4"))
    expect(held).toMatchObject({ deleted: 0, unlisted: 0 })
    expect(held.held).toContain("--allow-deletions 6")
    expect(await live(store)).toHaveLength(10)

    expect((await complete(store, people("p1", "p2", "p3", "p4"), { allowDeletions: 5 })).held).toBeDefined()
    const letThrough = await complete(store, people("p1", "p2", "p3", "p4"), { allowDeletions: 6 })
    expect(letThrough).toMatchObject({ deleted: 6, unlisted: 6 })
    expect(letThrough.held).toBeUndefined()
  })

  it("holds an empty batch however few records it would delete", async () => {
    const { store } = await recordsFixture(handles)
    await complete(store, people("a"))

    const held = await complete(store, [])
    expect(held).toMatchObject({ deleted: 0, unlisted: 0 })
    expect(held.held).toContain("listed 0 records")
    expect(await live(store)).toEqual(["a"])
  })

  it("lets a small share through without asking", async () => {
    const { store } = await recordsFixture(handles)
    await complete(store, people(...range(10)))

    expect(await complete(store, people(...range(6)))).toMatchObject({ unlisted: 4 })
  })

  it("never deletes after a batch with a refused record", async () => {
    const { store } = await recordsFixture(handles)
    await complete(store, people("a", "b", "c"))

    const broken = { key: "bad", type: "person", operation: "upsert", fields: { name: "No id" } }
    const held = await complete(store, [person("a"), broken], { allowDeletions: 100 })
    expect(held).toMatchObject({ refused: 1, deleted: 0, unlisted: 0 })
    expect(held.held).toContain("refused")
    expect(await live(store)).toEqual(["a", "b", "c"])
  })
})
