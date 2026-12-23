import { zipSync } from "fflate"
import { afterEach, expect, it } from "vitest"
import { detectExport } from "../domain/imports/detect.js"
import { ingestCallLog, ingestStatements } from "../services/ingest.js"
import { exportFixture } from "../testing/export-fixtures.js"
import { recordsFixture, type TestStore } from "../testing/records.js"

const handles: { close(): unknown }[] = []
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close()
})

const fixture = (name: string) => ({ name, text: exportFixture(name) })

const record = (store: TestStore, account: string, type: string, externalId: string) =>
  store.records.get({ provider: "import", account, type, externalId })

const issuesOf = (issues: { file: string; line?: number; message: string }[]) =>
  issues.map(({ line, message }) => [line ?? null, message.split(":")[0]])

it("tells call logs and statements from other exports, and leaves wcat's own templates to the table reader", () => {
  const kind = (name: string, text = exportFixture(name)) => detectExport([{ name, text }])
  expect(kind("calls-20261130.xml")).toBe("calls")
  expect(kind("call-log.csv")).toBe("calls")
  expect(kind("statement-current.csv")).toBe("statement")
  expect(kind("movimientos.csv")).toBe("statement")
  expect(kind("statement-1x.ofx")).toBe("statement")
  expect(kind("statement-2x.ofx")).toBe("statement")
  expect(kind("calls.csv", "external_id,kind,direction,phone,name,started_at,duration\n")).toBeUndefined()
  expect(kind("t.csv", "external_id,direction,amount,currency,date,description,wallet\n")).toBeUndefined()
})

it("imports an SMS Backup & Restore calls XML as call events, once, with every Android call type kept", async () => {
  const { store } = await recordsFixture(handles)
  const options = { provider: "import", account: "phone", batchId: "b-1", region: "gb" as const }
  const receipt = await ingestCallLog(store, [fixture("calls-20261130.xml")], options)
  expect(receipt).toMatchObject({ created: 5, refused: 0, errors: [] })
  expect(issuesOf(receipt.export)).toEqual([
    [10, "call type 9 is none of Android's 1-7"],
    [null, "1 call from a hidden number"],
  ])

  const orla = await record(store, "phone", "event", "call:+447700900311:1795950000000")
  expect(orla?.fields).toEqual({
    kind: "call",
    direction: "in",
    phone: "+447700900311",
    name: "Orla Pennick",
    started_at: "2026-11-29T11:00:00.000Z",
    duration: 184,
  })
  expect(orla?.entity).toMatch(/^event:/)
  const pair = await record(store, "phone", "event", "call:+447700900422:1795957200000")
  expect(pair?.fields).toMatchObject({ direction: "out", name: "Bram & Wen Hollis", duration: 62 })
  const unknown = await record(store, "phone", "event", "call:07700900533:1795964400000")
  expect(unknown?.fields).toEqual({
    kind: "call",
    direction: "missed",
    phone: "07700900533",
    started_at: "2026-11-29T15:00:00.000Z",
    duration: 0,
  })
  const rejected = await record(store, "phone", "event", "call:+447700900311:1795971600000")
  expect(rejected?.fields).toMatchObject({ direction: "missed", description: "Rejected" })
  const voicemail = await record(store, "phone", "event", "call:+447700900644:1795986000000")
  expect(voicemail?.fields).toMatchObject({ direction: "missed", duration: 0, description: "Voicemail" })

  const again = await ingestCallLog(store, [fixture("calls-20261130.xml")], { ...options, batchId: "b-2" })
  expect(again).toMatchObject({ created: 0, updated: 0, unchanged: 5, errors: [] })
})

it("reads a call log CSV in the zone given, day first from its dates, and leaves out a row it cannot read", async () => {
  const { store } = await recordsFixture(handles)
  const options = { provider: "import", account: "phone", batchId: "b-1", timeZone: "Europe/London" }
  const receipt = await ingestCallLog(store, [fixture("call-log.csv")], options)
  expect(receipt).toMatchObject({ created: 4, refused: 0, errors: [], timeZone: "Europe/London" })
  expect(issuesOf(receipt.export)).toEqual([[6, '"15/12/2026 25']])
  expect(receipt.export[0]?.message).toBe('"15/12/2026 25:00:00" is not a date and time: left out')
  const bram = await record(store, "phone", "event", `call:+447700900422:${Date.parse("2026-12-14T18:02:30Z")}`)
  expect(bram?.fields).toMatchObject({ direction: "out", duration: 65, name: "Bram Hollis", phone: "+44 7700 900422" })
  const missed = await record(store, "phone", "event", `call:+447700900866:${Date.parse("2026-12-02T11:40:12Z")}`)
  expect(missed?.fields).toMatchObject({ direction: "missed", duration: 0 })
  expect(missed?.fields).not.toHaveProperty("name")
})

it("refuses a call log CSV whose dates cannot tell day from month, unless the order is given", async () => {
  const { store } = await recordsFixture(handles)
  const text = "Name,Number,Date,Time,Duration,Type\nOrla Pennick,+447700900311,02/12/2026,09:05,95,Incoming\n"
  const options = { provider: "import", account: "phone", batchId: "b-1", timeZone: "UTC" }
  const refused = await ingestCallLog(store, [{ name: "log.csv", text }], options)
  expect(refused.created).toBe(0)
  expect(refused.export[0]?.message).toContain('pass dateOrder "dmy" or "mdy"')
  const read = await ingestCallLog(store, [{ name: "log.csv", text }], { ...options, dateOrder: "mdy" })
  expect(read.created).toBe(1)
  const call = await record(store, "phone", "event", `call:+447700900311:${Date.parse("2026-02-12T09:05:00Z")}`)
  expect(call?.fields).toMatchObject({ started_at: "2026-02-12T09:05:00.000Z" })
})

it("imports a CSV statement as one wallet and proposed transactions, two equal lines of a day kept as two", async () => {
  const { store } = await recordsFixture(handles)
  const options = { provider: "import", account: "current", batchId: "b-1", currency: "gbp" }
  const receipt = await ingestStatements(store, [fixture("statement-current.csv")], options)
  expect(receipt).toMatchObject({ created: 5, refused: 0, errors: [] })
  expect(receipt.proposed).toHaveLength(4)
  expect(issuesOf(receipt.export)).toEqual([[6, "no amount, or an amount of 0"]])
  const wallet = await record(store, "current", "wallet", "statement")
  expect(wallet?.fields).toEqual({ name: "current", kind: "bank", currency: "GBP" })
  const lines = await store.records.list({ provider: "import", account: "current", type: "transaction" })
  const fields = lines.items.map((one) => one.fields).sort((a, b) => String(a.date).localeCompare(String(b.date)))
  expect(fields.map(({ date, direction, amount }) => [date, direction, amount])).toEqual([
    ["2026-12-01", "out", "1450.00"],
    ["2026-12-03", "out", "4.20"],
    ["2026-12-03", "out", "4.20"],
    ["2026-12-15", "in", "2310.55"],
  ])
  expect(fields[0]).toMatchObject({ currency: "GBP", description: "STANDING ORDER QUAYSIDE LETTINGS RENT DEC" })

  const again = await ingestStatements(store, [fixture("statement-current.csv")], { ...options, batchId: "b-2" })
  expect(again).toMatchObject({ created: 0, unchanged: 5, errors: [] })
})

it("refuses a CSV statement with no currency, and reads one with ; and decimal commas after a preamble", async () => {
  const { store } = await recordsFixture(handles)
  const none = await ingestStatements(store, [fixture("statement-current.csv")], {
    provider: "import",
    account: "current",
    batchId: "b-1",
  })
  expect(none.created).toBe(0)
  expect(none.export[0]?.message).toContain('pass currency "EUR"')

  const options = { provider: "import", account: "cuenta", batchId: "b-1" }
  const receipt = await ingestStatements(store, [fixture("movimientos.csv")], options)
  expect(receipt).toMatchObject({ created: 4, refused: 0, errors: [] })
  const lines = await store.records.list({ provider: "import", account: "cuenta", type: "transaction" })
  expect(
    lines.items
      .map(({ fields }) => [fields.date, fields.direction, fields.amount, fields.currency, fields.description])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  ).toEqual([
    ["2026-12-02", "out", "63.18", "EUR", "Recibo Electra Faro S.A."],
    ["2026-12-05", "in", "250.00", "EUR", "Transferencia recibida Lucía Ferrán"],
    ["2026-12-20", "out", "1204.50", "EUR", "Compra Librería Alameda"],
  ])
})

it("imports OFX 1.x and 2.x: a wallet per account, keyed by FITID, an overlapping download adding nothing", async () => {
  const { store } = await recordsFixture(handles)
  const options = { provider: "import", account: "gullwing", batchId: "b-1" }
  const receipt = await ingestStatements(store, [fixture("statement-1x.ofx")], options)
  expect(receipt).toMatchObject({ created: 7, refused: 0, errors: [], export: [] })
  expect(receipt.proposed).toHaveLength(5)
  const wallets = await store.records.list({ provider: "import", account: "gullwing", type: "wallet" })
  expect(
    wallets.items.map(({ fields }) => fields).sort((a, b) => String(a.kind).localeCompare(String(b.kind))),
  ).toEqual([
    {
      name: "Gullwing Bank checking …5678",
      kind: "bank",
      currency: "USD",
      institution: "Gullwing Bank",
      number_hint: "5678",
    },
    {
      name: "Gullwing Bank card …9038",
      kind: "card",
      currency: "USD",
      institution: "Gullwing Bank",
      number_hint: "9038",
    },
  ])
  const lines = await store.records.list({ provider: "import", account: "gullwing", type: "transaction" })
  const byId = new Map(lines.items.map((one) => [one.externalId.split(":").pop(), one.fields]))
  expect(byId.get("2026120201")).toEqual({
    direction: "out",
    amount: "42.17",
    currency: "USD",
    date: "2026-12-02",
    booked_date: "2026-12-02",
    description: "CORNER GROCER #12 / POS PURCHASE",
    counterparty_name: "CORNER GROCER #12",
  })
  expect(byId.get("2026120402")).toMatchObject({ counterparty_name: "Wen & Bram Hollis", reference: "1042" })
  expect(byId.get("CC-77002")).toMatchObject({
    amount: "59.40",
    currency: "USD",
    description: "CAFE LISBOA / 55.00 EUR",
  })

  const v2 = await ingestStatements(store, [fixture("statement-2x.ofx")], { ...options, batchId: "b-2" })
  expect(v2).toMatchObject({ created: 1, unchanged: 2, errors: [] })
  expect(v2.proposed).toHaveLength(1)
  const parking = await store.records.list({ provider: "import", account: "gullwing", type: "transaction" })
  expect(parking.items.find((one) => one.externalId.endsWith(":2026122904"))?.fields).toMatchObject({
    date: "2026-12-29",
    description: "Tidewater Parking / Meter 18",
    counterparty_name: "Tidewater Parking",
  })
  const stored = JSON.stringify([...wallets.items, ...parking.items])
  expect(stored).not.toContain("4111000011119038")
  expect(stored).not.toContain("000012345678")
})

it("reads the lines banks write oddly: an empty SGML value, a FITID twice, a debit written negative", async () => {
  const { store } = await recordsFixture(handles)
  const sgml = [
    "OFXHEADER:100",
    "DATA:OFXSGML",
    "",
    "<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>EUR",
    "<BANKACCTFROM><BANKID>9999<ACCTID>ES0000001234<ACCTTYPE>CHECKING</BANKACCTFROM><BANKTRANLIST>",
    "<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261201<TRNAMT>-.89<FITID>A1<MEMO>",
    "<NAME>Kiosk Faro</STMTTRN>",
    "<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261202<TRNAMT>-3.10<FITID>A2<NAME>Kiosk Faro</STMTTRN>",
    "<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261202<TRNAMT>-3.10<FITID>A2<NAME>Kiosk Faro</STMTTRN>",
    "</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>",
  ].join("\n")
  const ofx = await ingestStatements(store, sgml, { provider: "import", account: "faro", batchId: "b-1" })
  expect(ofx).toMatchObject({ created: 4, refused: 0, errors: [] })
  expect(issuesOf(ofx.export)).toEqual([[null, "FITID A2 names 2 lines of this statement"]])
  const lines = await store.records.list({ provider: "import", account: "faro", type: "transaction" })
  expect(lines.items.map(({ fields }) => [fields.amount, fields.counterparty_name]).sort()).toEqual([
    ["0.89", "Kiosk Faro"],
    ["3.10", "Kiosk Faro"],
    ["3.10", "Kiosk Faro"],
  ])

  const csv = ["Date,Description,Paid out,Paid in", "02/12/2026,PARKING,-12.50,", "14/12/2026,REFUND,,7.00"].join("\n")
  const read = await ingestStatements(store, csv, {
    provider: "import",
    account: "current",
    batchId: "b-1",
    currency: "GBP",
  })
  expect(read.errors).toEqual([])
  const current = await store.records.list({ provider: "import", account: "current", type: "transaction" })
  expect(current.items.map(({ fields }) => [fields.description, fields.direction]).sort()).toEqual([
    ["PARKING", "out"],
    ["REFUND", "in"],
  ])
})

it("reads a fintech CSV: a date with its time, a declined line and another currency left out with a notice", async () => {
  const { store } = await recordsFixture(handles)
  const csv = [
    "Type,Product,Started Date,Completed Date,Description,Amount,Fee,Currency,State,Balance",
    "CARD_PAYMENT,Current,2026-11-30 10:15:03,2026-12-01 08:00:10,Harbour Bakery,-4.20,0.00,EUR,COMPLETED,95.80",
    "CARD_PAYMENT,Current,2026-12-02 09:00:00,,Ferry Tickets,-30.00,0.00,EUR,DECLINED,95.80",
    "CARD_PAYMENT,Current,2026-12-03 09:00:00,2026-12-03 09:00:01,Tidewater Parking,-6.00,0.00,USD,COMPLETED,95.80",
    "TOPUP,Current,2026-12-04 12:00:00,2026-12-04 12:00:02,Top-up by card,50.00,0.00,EUR,COMPLETED,145.80",
  ].join("\n")
  const receipt = await ingestStatements(store, csv, { provider: "import", account: "fintech", batchId: "b-1" })
  expect(receipt).toMatchObject({ created: 3, refused: 0, errors: [] })
  expect(issuesOf(receipt.export)).toEqual([
    [3, "declined"],
    [4, "in USD, and the account is in EUR"],
  ])
  const lines = await store.records.list({ provider: "import", account: "fintech", type: "transaction" })
  expect(lines.items.map(({ fields }) => [fields.date, fields.direction, fields.amount]).sort()).toEqual([
    ["2026-12-01", "out", "4.20"],
    ["2026-12-04", "in", "50.00"],
  ])
})

it("**reads an OFX statement in the encoding its header names**, inside a zip too, and refuses one that names none", async () => {
  const { store } = await recordsFixture(handles)
  const latin = (charset: string) =>
    Uint8Array.from(
      `OFXHEADER:100\nDATA:OFXSGML\n${charset}\n<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>EUR` +
        "<BANKACCTFROM><BANKID>9999<ACCTID>ES0000001234<ACCTTYPE>CHECKING</BANKACCTFROM><BANKTRANLIST>" +
        "<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261201<TRNAMT>-1.00<FITID>A1<NAME>José Muñoz</STMTTRN>" +
        "</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>",
      (one) => one.charCodeAt(0),
    )
  const names = async (name: string, bytes: Uint8Array, account: string) => {
    await ingestStatements(store, [{ name, bytes }], { provider: "import", account, batchId: "b-1" })
    const { items } = await store.records.list({ provider: "import", account, type: "transaction" })
    return items.map(({ fields }) => fields.counterparty_name)
  }
  expect(await names("a.ofx", latin("CHARSET:1252"), "plain")).toEqual(["José Muñoz"])
  expect(await names("a.zip", zipSync({ "a.ofx": latin("CHARSET:1252") }), "zipped")).toEqual(["José Muñoz"])
  await expect(names("a.ofx", latin("VERSION:102"), "unnamed")).rejects.toMatchObject({
    details: { reason: "file.encoding-unknown", path: "a.ofx" },
  })
})
