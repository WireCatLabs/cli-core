import { createReadStream, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { afterEach, expect, it } from "vitest"
import type { IngestError } from "../domain/records.js"
import { ingestLines, jsonlLines } from "../services/ingest.js"
import { recordsFixture, SOURCE, upsert } from "../testing/records.js"

const handles: { close(): unknown }[] = []
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close()
})

const HEADER = JSON.stringify({ schema_version: 1, source: SOURCE })
const shipment = (n: number) => JSON.stringify(upsert("custom:shipment", `s-${n}`, { weight: n }))

it("reads stdin line by line, skips blank lines, and refuses a broken line at its index", async () => {
  const { store } = await recordsFixture(handles)
  const stdin = Readable.from([`\n${HEADER}\r\n`, `${shipment(1)}\n\n`, "not json\n", shipment(2)])
  const issues: IngestError[] = []
  const receipt = await ingestLines(store, jsonlLines(stdin), {
    account: SOURCE.account,
    onIssue: (one) => issues.push(one),
  })
  expect(receipt).toMatchObject({ created: 2, refused: 1, truncated: false })
  expect(issues).toEqual([expect.objectContaining({ pointer: "/records/1", code: "record.invalid" })])
  expect(await store.records.get({ ...SOURCE, type: "custom:shipment", externalId: "s-2" })).toBeDefined()
})

it("refuses a header that is not one, and an envelope sent as its first line", async () => {
  const { store } = await recordsFixture(handles)
  const whole = JSON.stringify({ schema_version: 1, source: SOURCE, records: [] })
  const receipt = await ingestLines(store, jsonlLines(Readable.from([whole])), { account: SOURCE.account })
  expect(receipt.errors).toEqual([expect.objectContaining({ pointer: "/records", code: "envelope.invalid" })])
  const other = await ingestLines(store, jsonlLines(Readable.from([HEADER])), { account: "someone-else" })
  expect(other.errors).toEqual([expect.objectContaining({ code: "envelope.account-mismatch" })])
})

it("streams a file in chunks, and a dry run gives the true receipt across chunks while writing nothing", async () => {
  const { store } = await recordsFixture(handles)
  const path = join(mkdtempSync(join(tmpdir(), "lines-")), "erp.jsonl")
  const records = [
    upsert(
      "invoice",
      "i-1",
      { direction: "receivable", currency: "EUR", lines: [{ description: "x", amount: "5.00" }] },
      {
        relations: [{ role: "counterparty", type: "organization", external_id: "c" }],
      },
    ),
    ...Array.from({ length: 5 }, (_, n) => upsert("custom:filler", `f-${n}`, { n })),
    upsert("organization", "c", { name: "Late client" }),
  ]
  writeFileSync(path, [HEADER, ...records.map((one) => JSON.stringify(one))].join("\n"))
  const options = { account: SOURCE.account, chunk: 2 }
  const dry = await ingestLines(store, jsonlLines(createReadStream(path)), { ...options, dryRun: true })
  expect(dry).toMatchObject({ dryRun: true, created: 7, waiting: [], proposed: [expect.stringMatching(/^invoice:/)] })
  expect((await store.records.list(SOURCE)).items).toEqual([])
  expect((await store.finance.invoices()).items).toEqual([])

  const real = await ingestLines(store, jsonlLines(createReadStream(path)), options)
  expect(real).toMatchObject({ dryRun: false, created: 7, waiting: [], proposed: dry.proposed })
})

it("keeps the first 1000 entries of a list and says so, while the counts stay exact", async () => {
  const { store } = await recordsFixture(handles)
  const broken = Array.from({ length: 1003 }, () => "{}")
  let told = 0
  const receipt = await ingestLines(store, jsonlLines(Readable.from([HEADER, ...broken].map((line) => `${line}\n`))), {
    account: SOURCE.account,
    onIssue: () => {
      told += 1
    },
  })
  expect(receipt).toMatchObject({ refused: 1003, truncated: true })
  expect(receipt.errors).toHaveLength(1000)
  expect(told).toBe(1003)
})

it("pages the waiting list and stops it at 1000, saying so", async () => {
  const { store } = await recordsFixture(handles)
  const deals = Array.from({ length: 1001 }, (_, n) =>
    JSON.stringify(upsert("deal", `d-${n}`, { title: `Deal ${n}`, pipeline: "missing", stage: "new" })),
  )
  const receipt = await ingestLines(store, jsonlLines(Readable.from([HEADER, ...deals].map((line) => `${line}\n`))), {
    account: SOURCE.account,
  })
  expect(receipt).toMatchObject({ created: 1001, truncated: true })
  expect(receipt.waiting).toHaveLength(1000)
  expect(receipt.waiting.at(-1)).toMatchObject({ key: "deal-d-999", pointer: "/records/999/fields/pipeline" })
}, 60_000)

it("**refuses lines that are not UTF-8**, and keeps letters and line ends cut between two chunks", async () => {
  const lines = async (...chunks: Uint8Array[]) => {
    const read: string[] = []
    for await (const line of jsonlLines(Readable.from(chunks))) read.push(line)
    return read
  }
  const text = new TextEncoder().encode('{"name":"José"}\r\n{"name":"Пётр"}\r\n')
  for (let cut = 1; cut < text.length; cut += 1)
    expect(await lines(text.subarray(0, cut), text.subarray(cut))).toEqual(['{"name":"José"}', '{"name":"Пётр"}'])
  await expect(lines(Uint8Array.from([0x7b, 0x7d, 0x0a]), Uint8Array.from([0x4a, 0xe9, 0x0a]))).rejects.toMatchObject({
    code: "validation_error",
    message: expect.stringContaining("after line 1"),
    details: { reason: "file.encoding-unknown" },
  })
})
