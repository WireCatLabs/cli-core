import { afterEach, describe, expect, it } from "vitest"
import { ingest, ingestLinkedin } from "../services/ingest.js"
import { envelopeOf, recordsFixture, SOURCE, upsert } from "../testing/records.js"

const handles: { close(): unknown }[] = []
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close()
})

const person = (id: string) => upsert("person", id, { name: `Person ${id}` })
const people = (...ids: string[]) => ids.map(person)
const range = (count: number, prefix = "p") => Array.from({ length: count }, (_, at) => `${prefix}${at + 1}`)

const fixture = async () => {
  const { store, now } = await recordsFixture(handles)
  const complete = (
    records: unknown[],
    {
      types = ["person"],
      since = now(),
      allowDeletions = 0,
      account = SOURCE.account,
      provider = SOURCE.provider,
      ...options
    }: {
      types?: string[]
      since?: number
      allowDeletions?: number
      account?: string
      provider?: string
      dryRun?: boolean
      chunk?: number
    } = {},
  ) =>
    ingest(store, envelopeOf(records, { account, provider }), {
      account,
      complete: { types, since, allowDeletions },
      ...options,
    })
  const live = async ({ account = SOURCE.account, provider = SOURCE.provider, type = "person" } = {}) =>
    (await store.records.list({ provider, account, type, deleted: false, limit: 500 })).items
      .map((record) => record.externalId)
      .sort()
  return { store, now, complete, live }
}

describe("a complete import", () => {
  it("deletes what the next complete batch no longer lists, and only once", async () => {
    const { store, complete, live } = await fixture()
    await complete(people("a", "b", "c"))

    const second = await complete(people("a", "b"))
    expect(second).toMatchObject({ unchanged: 2, deleted: 1, unlisted: 1 })
    expect(second.held).toBeUndefined()
    expect(second.flagged.map(({ key }) => key)).toEqual(["unlisted:person:c"])
    expect(await live()).toEqual(["a", "b"])
    expect(await store.records.get({ ...SOURCE, type: "person", externalId: "c" })).toMatchObject({
      deletedAt: expect.any(String),
    })

    const again = await complete(people("a", "b"))
    expect(again).toMatchObject({ unchanged: 2, deleted: 0, unlisted: 0 })
  })

  it("brings a record back when a later batch lists it again", async () => {
    const { complete, live } = await fixture()
    await complete(people("a", "b", "c"))
    await complete(people("a", "b"))

    expect(await complete(people("a", "b", "c"))).toMatchObject({ updated: 1, deleted: 0, unlisted: 0 })
    expect(await live()).toEqual(["a", "b", "c"])
  })

  it("a batch that is not complete deletes nothing it leaves out", async () => {
    const { store, complete, live } = await fixture()
    await complete(people("a", "b", "c"))

    const partial = await ingest(store, envelopeOf(people("a")), { account: SOURCE.account })
    expect(partial).toMatchObject({ unchanged: 1, deleted: 0 })
    expect(partial.unlisted).toBeUndefined()
    expect(await live()).toEqual(["a", "b", "c"])
  })

  it("leaves another account's, another provider's and another type's records alone", async () => {
    const { complete, live } = await fixture()
    await complete([...people("a", "b"), upsert("organization", "o", { name: "Company" })])
    await complete(people("x"), { account: "other-test" })
    await complete(people("y"), { provider: "other-provider" })

    await complete(people("a"))
    expect(await live({ type: "organization" })).toEqual(["o"])
    expect(await live()).toEqual(["a"])
    expect(await live({ account: "other-test" })).toEqual(["x"])
    expect(await live({ provider: "other-provider" })).toEqual(["y"])
  })

  it("leaves alone what another import wrote after the source was read", async () => {
    const { store, now, complete, live } = await fixture()
    await complete(people("a", "b", "c"))

    const since = now()
    const changed = upsert("person", "b", { name: "Person b, renamed" })
    await ingest(store, envelopeOf([changed, person("d")]), { account: SOURCE.account })

    await complete(people("a"), { since })
    expect(await live()).toEqual(["a", "b", "d"])
  })

  it("a dry run reports what it would delete and writes nothing", async () => {
    const { complete, live } = await fixture()
    await complete(people("a", "b", "c"))

    const rehearsed = await complete(people("a", "b"), { dryRun: true })
    expect(rehearsed).toMatchObject({ dryRun: true, deleted: 1, unlisted: 1 })
    expect(await live()).toEqual(["a", "b", "c"])
  })

  it("deletes across chunks", async () => {
    const { complete, live } = await fixture()
    await complete(people(...range(9)))

    expect(await complete(people("p1"), { chunk: 3 })).toMatchObject({ deleted: 8, unlisted: 8 })
    expect(await live()).toEqual(["p1"])
  })

  it("deletes past an envelope key that reads like the sweep's own", async () => {
    const { complete, live } = await fixture()
    await complete(people("a", "b"))

    await complete([{ ...person("a"), key: "unlisted:person:b" }])
    expect(await live()).toEqual(["a"])
  })
})

describe("a complete import is held", () => {
  it("when it would delete most of ten or more records, until --allow-deletions covers it", async () => {
    const { complete, live } = await fixture()
    await complete(people(...range(10)))

    const held = await complete(people(...range(4)))
    expect(held).toMatchObject({ deleted: 0, unlisted: 0 })
    expect(held.held).toEqual([expect.stringContaining("--allow-deletions 6")])
    expect(await live()).toHaveLength(10)

    expect((await complete(people(...range(4)), { allowDeletions: 5 })).held).toHaveLength(1)
    const letThrough = await complete(people(...range(4)), { allowDeletions: 6 })
    expect(letThrough).toMatchObject({ deleted: 6, unlisted: 6 })
    expect(letThrough.held).toBeUndefined()
  })

  it("not for a small share", async () => {
    const { complete } = await fixture()
    await complete(people(...range(10)))

    expect(await complete(people(...range(6)))).toMatchObject({ unlisted: 4 })
  })

  it("for the one type the batch lacks, while another type's missing record goes", async () => {
    const { complete, live } = await fixture()
    const types = ["person", "organization"]
    const companies = range(30, "o").map((id) => upsert("organization", id, { name: `Company ${id}` }))
    await complete([...people(...range(60)), ...companies], { types })

    const receipt = await complete(people(...range(59)), { types })
    expect(await live({ type: "organization" })).toHaveLength(30)
    expect(await live()).toHaveLength(59)
    expect(receipt.held).toEqual([expect.stringContaining("listed 0 organization records")])
  })

  it("when every record is replaced, by new ones or by ones deleted before", async () => {
    const { complete, live } = await fixture()
    await complete(people(...range(50)))

    await complete(people(...range(50, "q")))
    expect(await live()).toHaveLength(100)

    await complete(people(...range(50, "q")), { allowDeletions: 50 })
    expect(await live()).toHaveLength(50)
    await complete(people(...range(50)))
    expect(await live()).toHaveLength(100)
  })

  it("after a refused record, whatever the count", async () => {
    const { complete, live } = await fixture()
    await complete(people("a", "b", "c"))

    const broken = { key: "bad", type: "person", operation: "upsert", fields: { name: "No id" } }
    const held = await complete([person("a"), broken], { allowDeletions: 100 })
    expect(held).toMatchObject({ refused: 1, deleted: 0, unlisted: 0 })
    expect(held.held).toHaveLength(1)
    expect(await live()).toEqual(["a", "b", "c"])
  })

  it.each([{ allowDeletions: Number.NaN }, { since: Number.NaN }])(
    "never by a number that is none: $allowDeletions $since is refused before a write",
    async (wrong) => {
      const { complete, live } = await fixture()
      await complete(people(...range(10)))

      await expect(complete(people("new"), wrong)).rejects.toMatchObject({ code: "validation_error" })
      expect(await live()).toHaveLength(10)
    },
  )
})

describe("a complete LinkedIn import", () => {
  const HEADER = "CONVERSATION ID,FROM,SENDER PROFILE URL,DATE,CONTENT,IS MESSAGE DRAFT\n"
  const row = (text: string, { date = "2026-11-21 08:00:00 UTC", draft = "No" } = {}) =>
    `c-7,Vera Holm,https://linkedin.com/in/vera-holm-acme,${date},${text},${draft}\n`
  const linkedin = async () => {
    const { store, now, live } = await fixture()
    const source = { provider: "linkedin", account: "member-test" }
    const sync = (rows: string[], name = "messages.csv", header = HEADER) =>
      ingestLinkedin(store, [{ name, text: `${header}${rows.join("")}` }], {
        ...source,
        batchId: "li-1",
        complete: { types: ["message"], since: now() },
      })
    return { sync, messages: () => live({ ...source, type: "message" }) }
  }

  it("keeps the stored message of a row it cannot read", async () => {
    const { sync, messages } = await linkedin()
    await sync([row("one"), row("two")])

    const receipt = await sync([row("one"), row("two", { date: "soon" })])
    expect(await messages()).toHaveLength(2)
    expect(receipt.held).toHaveLength(1)
  })

  it("deletes past a draft and an owner it did not find", async () => {
    const { sync, messages } = await linkedin()
    await sync([row("one"), row("two")])

    const receipt = await sync([row("one"), row("not sent", { date: "", draft: "Yes" })])
    expect(receipt.export.length).toBeGreaterThan(1)
    expect(receipt.held).toBeUndefined()
    expect(await messages()).toHaveLength(1)
  })
})
