import { describe, expect, it } from "vitest"
import { envelopeErrors } from "./records.js"
import {
  csvRows,
  envelopeOfCsv,
  recordColumns,
  recordTemplate,
  TABLE_RECORD_TYPES,
  TableError,
} from "./records-table.js"

const source = { provider: "sheet", account: "rentals", batch_id: "b1" }

describe("templates", () => {
  it("has a template for every type a sheet can carry, and each one is an envelope the store accepts", () => {
    expect(TABLE_RECORD_TYPES).toEqual(expect.arrayContaining(["message", "event", "person"]))
    for (const type of ["document", "message", "event"])
      expect(JSON.parse(recordTemplate(type, "json")).source.provider).toBe("import")
    for (const type of TABLE_RECORD_TYPES) {
      const json = JSON.parse(recordTemplate(type, "json", { source }))
      expect(envelopeErrors(json, "rentals"), type).toEqual([])
    }
  })

  it("writes a CSV header Excel opens as UTF-8, in the separator asked for", () => {
    const csv = recordTemplate("invoice", "csv", { separator: ";" })
    expect(csv.startsWith("﻿external_id;direction;number;")).toBe(true)
    expect(csv).toContain(";counterparty;")
    expect(csv).toContain(";lines.amount")
  })

  it("marks what a type requires: a transaction's wallet, a pipeline's stages", () => {
    const required = (type: string) =>
      recordColumns(type)
        .filter((c) => c.required)
        .map((c) => c.name)
    expect(required("transaction")).toEqual(expect.arrayContaining(["external_id", "amount", "wallet"]))
    expect(required("pipeline")).toEqual(expect.arrayContaining(["stages.external_id", "stages.name"]))
  })
})

describe("reading a sheet", () => {
  it("reads what Russian Excel saves: semicolons, a BOM, decimal commas and dotted dates", () => {
    const csv =
      "﻿external_id;direction;number;currency;issue_date;total;counterparty\r\n" +
      "INV-1;in;7;rub;09.11.2026;10 000,50;organization:C-1\r\n"
    const { envelope } = envelopeOfCsv(csv, { type: "invoice", source })
    expect(envelope.records).toEqual([
      {
        key: "invoice:INV-1",
        type: "invoice",
        external_id: "INV-1",
        operation: "upsert",
        fields: { direction: "in", number: "7", currency: "RUB", issue_date: "2026-11-09", total: "10000.50" },
        relations: [{ role: "counterparty", type: "organization", external_id: "C-1" }],
      },
    ])
    expect(envelopeErrors(envelope, "rentals")).toEqual([])
  })

  it("adds a line a row, where a row repeats the invoice's external id", () => {
    const csv = [
      "external_id,currency,lines.description,lines.amount",
      "INV-1,EUR,Bike,100.00",
      "INV-1,,Helmet,25.00",
    ].join("\n")
    const { envelope, placeOf } = envelopeOfCsv(csv, { type: "invoice", source })
    expect(envelope.records[0]?.fields).toEqual({
      currency: "EUR",
      lines: [
        { description: "Bike", amount: "100.00" },
        { description: "Helmet", amount: "25.00" },
      ],
    })
    expect(placeOf("/records/0/fields/lines/1/amount")).toEqual({ line: 3, column: "lines.amount" })
    expect(placeOf("/records/0/fields/currency")).toEqual({ line: 2, column: "currency" })
    expect(placeOf("/records/0/type")).toEqual({ line: 2 })
  })

  it("names a role's single target by its external id, and several by type", () => {
    const csv = "external_id,direction,amount,date,wallet\nT-1,out,5.00,2026-11-01,W-1\n"
    const { envelope } = envelopeOfCsv(csv, { type: "transaction", source })
    expect(envelope.records[0]?.relations).toEqual([{ role: "wallet", type: "wallet", external_id: "W-1" }])
  })

  it("reads a message's sender and its recipients split on |, and a person's organization as its member-of", () => {
    const messages =
      "external_id,kind,direction,thread,body,sent_at,sender,recipients\n" +
      "M-1,linkedin,in,conv-7,Hi,2026-11-01T09:00:00Z,P-1,P-2 | P-3\n"
    const [message] = envelopeOfCsv(messages, { type: "message", source }).envelope.records
    expect(message?.fields).toMatchObject({ kind: "linkedin", thread: "conv-7" })
    expect(message?.relations).toEqual([
      { role: "sender", type: "person", external_id: "P-1" },
      { role: "recipients", type: "person", external_id: "P-2" },
      { role: "recipients", type: "person", external_id: "P-3" },
    ])
    const people = "external_id,name,profile_url,organization\nP-1,Mira Kovac,https://linkedin.com/in/mira,O-1\n"
    const [person] = envelopeOfCsv(people, { type: "person", source }).envelope.records
    expect(person?.relations).toEqual([{ role: "member-of", type: "organization", external_id: "O-1" }])
    expect(recordColumns("event").map((c) => c.name)).toEqual(expect.arrayContaining(["attendees", "organizer"]))
  })

  it("refuses a column the type does not have and a party without its type, naming the line and column", () => {
    const bad = (type: string, csv: string) => {
      try {
        envelopeOfCsv(csv, { type, source })
      } catch (e) {
        if (e instanceof TableError) return e.errors.map((x) => [x.place, x.message])
      }
      return []
    }
    expect(bad("invoice", "external_id,totl\nI,1\n")).toEqual([
      [{ line: 1, column: "totl" }, expect.stringContaining("invoice has no field for: totl")],
    ])
    expect(bad("invoice", "external_id,counterparty\nI,C-1\n")).toEqual([
      [{ line: 2, column: "counterparty" }, expect.stringContaining("<type>:<external id>")],
    ])
  })

  it("keeps a separator, a quote and a line break inside quotes", () => {
    expect(csvRows('a,"b, ""c""\nd"\n', ",")).toEqual([{ cells: ["a", 'b, "c"\nd'], line: 1 }])
  })
})

it("splits a person's e-mails and phones on |, and keeps one as it was", () => {
  const { envelope } = envelopeOfCsv(
    "external_id,email,phone\nP-1,a@acme-test.org | b@acme-test.org,+34 600 000 001\n",
    { type: "person", source },
  )
  expect(envelope.records[0]?.fields).toEqual({
    email: ["a@acme-test.org", "b@acme-test.org"],
    phone: "+34 600 000 001",
  })
  expect(envelopeErrors(envelope, source.account)).toEqual([])
})

it("splits every role that takes many on |, into one relation each", () => {
  for (const type of TABLE_RECORD_TYPES)
    for (const column of recordColumns(type).filter((one) => one.kind === "role" && one.many)) {
      const [target = ""] = column.targets ?? []
      const value = (id: string) => ((column.targets?.length ?? 0) > 1 ? `${target}:${id}` : id)
      const { envelope } = envelopeOfCsv(`external_id,${column.name}\nR-1,${value("A")}|${value("B")}\n`, {
        type,
        source,
      })
      expect(envelope.records[0]?.relations, `${type}.${column.name}`).toEqual([
        { role: column.name, type: target, external_id: "A" },
        { role: column.name, type: target, external_id: "B" },
      ])
    }
})
