import { afterEach, describe, expect, it } from "vitest"
import { envelopeOfFolder, tableTypeOfFile } from "../domain/records-folder.js"
import { TableError } from "../domain/records-table.js"
import { ingest } from "../services/ingest.js"
import { recordsFixture } from "../testing/records.js"

const handles: { close(): unknown }[] = []
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close()
})

const SOURCE = { provider: "import", account: "crm-export", batch_id: "folder-1" }

const FOLDER = [
  {
    name: "deals.csv",
    text:
      "external_id,title,pipeline,stage,amount,currency,organization,person\r\n" +
      "D-1,Harbour fit-out,Sales,Proposal,12 500,eur,C-1,P-1|P-2\r\n",
  },
  {
    name: "pipelines.csv",
    text:
      "external_id,kind,name,stages.external_id,stages.name,stages.outcome\r\n" +
      "Sales,deal,Sales,Proposal,Proposal,open\r\nSales,,,Won,Won,won\r\n",
  },
  {
    name: "people.csv",
    text:
      "external_id;name;email;phone;member-of\r\n" +
      "P-1;Marta Quilez;marta@acme-test.org|mq@acme-test.org;+34 600 000 001|+34 600 000 002;C-1\r\n" +
      "P-2;Oren Dallow;oren@acme-test.org;;C-1\r\n",
  },
  { name: "companies.csv", text: "external_id,name\r\nC-1,Acme Harbour Works\r\n" },
]

const run = async (
  store: Awaited<ReturnType<typeof recordsFixture>>["store"],
  dryRun: boolean,
  batch: string,
  chunk?: number,
) =>
  ingest(store, envelopeOfFolder(FOLDER, { source: { ...SOURCE, batch_id: batch } }).envelope, {
    account: SOURCE.account,
    dryRun,
    ...(chunk === undefined ? {} : { chunk }),
  })

describe("a folder of tables", () => {
  it("checks and imports every file in one run, relations across files resolved, and again as all unchanged", async () => {
    const { store } = await recordsFixture(handles)
    const checked = await run(store, true, "folder-1", 2)
    expect(checked).toMatchObject({ dryRun: true, created: 5, refused: 0, waiting: [], errors: [] })
    expect((await store.records.list({ ...SOURCE, limit: 10 })).items).toEqual([])

    expect(await run(store, false, "folder-1")).toMatchObject({ created: 5, refused: 0, waiting: [], errors: [] })
    const marta = await store.records.get({ ...SOURCE, type: "person", externalId: "P-1" })
    const deal = await store.records.get({ ...SOURCE, type: "deal", externalId: "D-1" })
    expect(deal?.entity).toMatch(/^deal:/)
    expect(await store.people.personOf({ provider: "email", id: "mq@acme-test.org" })).toMatchObject({
      uid: marta?.entity?.slice("person:".length),
    })
    expect(await store.people.personOf({ provider: "phone", id: "+34600000002" })).toMatchObject({
      uid: marta?.entity?.slice("person:".length),
    })
    const incoming = await store.records.incoming({ entity: marta?.entity as string })
    expect(incoming.map(({ role, record }) => [role, record.type])).toContainEqual(["person", "deal"])

    expect(await run(store, false, "folder-2")).toMatchObject({ created: 0, updated: 0, unchanged: 5, refused: 0 })
  })

  it("reads JSON rows as the table of their type, a list a cell's values", async () => {
    const { store } = await recordsFixture(handles)
    const read = envelopeOfFolder(
      [
        {
          name: "contacts.json",
          text: JSON.stringify([
            { external_id: "P-7", name: "Ines Varo", email: ["ines@acme-test.org", "iv@acme-test.org"] },
          ]),
        },
        { name: "orgs.json", text: JSON.stringify([{ external_id: "C-7", name: "Varo Studio" }]) },
        { name: "projects.json", text: "[]" },
      ],
      { source: SOURCE },
    )
    expect(read.envelope.records.map(({ type, external_id }) => `${type}:${external_id}`)).toEqual([
      "organization:C-7",
      "person:P-7",
    ])
    expect(read.envelope.records[1]?.fields).toMatchObject({ email: ["ines@acme-test.org", "iv@acme-test.org"] })
    expect(await ingest(store, read.envelope, { account: SOURCE.account })).toMatchObject({ created: 2, errors: [] })
  })

  it("names the file, line and column of each refusal, the store's included", async () => {
    const { store } = await recordsFixture(handles)
    const read = envelopeOfFolder(
      [
        { name: "companies.csv", text: "external_id,name\r\nC-1,Acme Harbour Works\r\n" },
        { name: "deals.csv", text: "external_id,title,pipeline,stage,amount\r\nD-1,Fit-out,Sales,Won,lots\r\n" },
      ],
      { source: SOURCE },
    )
    const receipt = await ingest(store, read.envelope, { account: SOURCE.account, dryRun: true })
    expect(receipt.errors.map((error) => read.placeOf(error.pointer))).toEqual([
      { file: "deals.csv", line: 2, column: "amount" },
    ])
  })

  it("refuses the whole folder, by file, when a name or a sheet cannot be read", () => {
    const refusal = (files: { name: string; text: string }[]) => {
      try {
        envelopeOfFolder(files, { source: SOURCE })
      } catch (error) {
        if (error instanceof TableError) return error.errors.map(({ place }) => place)
        throw error
      }
      return []
    }
    expect(
      refusal([
        { name: "people.csv", text: "external_id,name\r\nP-1,Marta Quilez\r\n" },
        { name: "receipts.csv", text: "external_id\r\nR-1\r\n" },
        { name: "contacts.vcf", text: "BEGIN:VCARD" },
        { name: ".DS_Store", text: "" },
      ]),
    ).toEqual([
      { line: 1, file: "receipts.csv" },
      { line: 1, file: "contacts.vcf" },
    ])
    expect(
      refusal([
        { name: "people.csv", text: "external_id,name,nickname\r\nP-1,Marta,MQ\r\n" },
        { name: "people.json", text: JSON.stringify([{ external_id: "P-2" }, { name: "No id" }]) },
      ]),
    ).toEqual([
      { line: 1, column: "nickname", file: "people.csv" },
      { line: 2, column: "external_id", file: "people.json" },
    ])
  })
})

it("takes a type from a file's name, its plural or a common alias", () => {
  expect(
    ["people.csv", "Contacts.JSON", "persons.csv", "companies.csv", "orgs.csv", "deals.csv", "invoice.csv"].map(
      tableTypeOfFile,
    ),
  ).toEqual(["person", "person", "person", "organization", "organization", "deal", "invoice"])
  expect(tableTypeOfFile("/exports/meetings.csv")).toBe("event")
  expect(tableTypeOfFile("notes.csv")).toBe("document")
  expect(tableTypeOfFile("receipts.csv")).toBeUndefined()
})
