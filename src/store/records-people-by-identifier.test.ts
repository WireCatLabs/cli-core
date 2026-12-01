import { afterEach, describe, expect, it } from "vitest"
import { envelopeOfFolder } from "../domain/records-folder.js"
import { envelopeOfCsv, recordTemplate, type TableError } from "../domain/records-table.js"
import { ingest } from "../services/ingest.js"
import { recordsFixture, type TestStore } from "../testing/records.js"

const handles: { close(): unknown }[] = []
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close()
})

const ACCOUNT = "mail-export"
const source = (batch: string) => ({ provider: "import", account: ACCOUNT, batch_id: batch })

const MESSAGES =
  "external_id,kind,direction,thread,subject,body,sent_at,sender,recipients\r\n" +
  "m-1,email,in,t-1,Quay drawings,Could we review them on Friday?,2026-11-20T09:00:00Z," +
  "Zorvia Quell <Zorvia@Acme-Test.org>,https://www.linkedin.com/in/Brannoc-Hale/|email:ilse@acme-test.org\r\n" +
  "m-2,email,in,t-1,Re: Quay drawings,Friday works,2026-11-20T09:30:00Z," +
  "http://linkedin.com/in/brannoc-hale?trk=x,zorvia@acme-test.org|ilse@acme-test.org\r\n"

const persons = (store: TestStore) =>
  store.records.list({ provider: "import", account: ACCOUNT, type: "person", limit: 50 })

const personCount = (sql: () => { prepare(q: string): { get(): unknown } }) =>
  Number((sql().prepare("SELECT count(*) AS n FROM persons").get() as { n: number }).n)

const csv = (text: string, type: string, batch: string, options?: { phone_region?: string }) =>
  envelopeOfCsv(text, { type, source: source(batch), ...(options ? { options } : {}) })

describe("people a role cell names by an identifier", () => {
  it("imports messages whose people are e-mails and profile pages alone, each made once, and again unchanged", async () => {
    const { store, sql } = await recordsFixture(handles)
    const before = personCount(sql)
    const { envelope, placeOf } = csv(MESSAGES, "message", "b-1")
    expect(envelope.records.slice(0, 3).map(({ external_id, fields }) => [external_id, fields])).toEqual([
      ["email:zorvia@acme-test.org", { email: "zorvia@acme-test.org", name: "Zorvia Quell" }],
      ["url:https://linkedin.com/in/brannoc-hale", { profile_url: "https://linkedin.com/in/brannoc-hale" }],
      ["email:ilse@acme-test.org", { email: "ilse@acme-test.org" }],
    ])
    expect(placeOf("/records/1/fields")).toEqual({ line: 2, column: "recipients" })
    expect(placeOf("/records/4/fields/body")).toEqual({ line: 3, column: "body" })

    const receipt = await ingest(store, envelope, { account: ACCOUNT, chunk: 1 })
    expect(receipt).toMatchObject({ created: 5, refused: 0, waiting: [], unmatched: [], errors: [] })
    expect(personCount(sql) - before).toBe(3)
    const zorvia = await store.people.personOf({ provider: "email", id: "zorvia@acme-test.org" })
    expect(zorvia?.displayName).toBe("Zorvia Quell")
    expect(
      await store.people.personOf({ provider: "profile-url", id: "https://linkedin.com/in/brannoc-hale" }),
    ).toBeTruthy()

    const again = await ingest(store, csv(MESSAGES, "message", "b-2").envelope, { account: ACCOUNT })
    expect(again).toMatchObject({ created: 0, updated: 0, unchanged: 5, refused: 0 })
    expect(personCount(sql) - before).toBe(3)
  })

  it("links a later people sheet with the same e-mail to the person the messages made", async () => {
    const { store, sql } = await recordsFixture(handles)
    await ingest(store, csv(MESSAGES, "message", "b-1").envelope, { account: ACCOUNT })
    const before = personCount(sql)
    const people = "external_id,name,email\r\nP-7,Ilse Varga,ilse@acme-test.org\r\n"
    const receipt = await ingest(store, csv(people, "person", "b-2").envelope, { account: ACCOUNT })
    expect(receipt).toMatchObject({ created: 1, refused: 0, unmatched: [], errors: [] })
    expect(personCount(sql)).toBe(before)
    const records = (await persons(store)).items
    const entityOf = (id: string) => records.find(({ externalId }) => externalId === id)?.entity
    expect(entityOf("P-7")).toBe(entityOf("email:ilse@acme-test.org"))
    expect((await store.people.personOf({ provider: "email", id: "ilse@acme-test.org" }))?.displayName).toBe(
      "Ilse Varga",
    )
  })

  it("never names the owner's person from a later sheet", async () => {
    const { store, sql } = await recordsFixture(handles)
    await ingest(store, csv(MESSAGES, "message", "b-1").envelope, { account: ACCOUNT })
    const owner = await store.people.personOf({ provider: "email", id: "ilse@acme-test.org" })
    sql().prepare("UPDATE persons SET owner = 1 WHERE id = ?").run(Number(owner?.uid))
    const people = "external_id,name,email\r\nP-7,Johnny,ilse@acme-test.org\r\n"
    expect(await ingest(store, csv(people, "person", "b-2").envelope, { account: ACCOUNT })).toMatchObject({
      created: 1,
      errors: [],
    })
    expect(sql().prepare("SELECT name FROM persons WHERE id = ?").get(Number(owner?.uid))).toEqual({ name: null })
  })

  it("makes one person for a handle, and for an address both a message and an event sheet of a folder name", async () => {
    const { store, sql } = await recordsFixture(handles)
    const before = personCount(sql)
    const folder = [
      {
        name: "messages.csv",
        text:
          "external_id,kind,direction,thread,body,sent_at,sender\r\n" +
          "m-1,chat,in,t-1,Hello,2026-11-20T09:00:00Z,handle:@Zorvia\r\n" +
          "m-2,chat,in,t-1,Hi,2026-11-20T09:10:00Z,email:lena@acme-test.org\r\n",
      },
      {
        name: "events.csv",
        text:
          "external_id,kind,title,started_at,duration,attendees\r\n" +
          "ev-1,meeting,Quay review,2026-11-27T10:00:00Z,3600,Lena@acme-test.org\r\n",
      },
      { name: "people.csv", text: "external_id,name\r\nemail:lena@acme-test.org,Lena Ortiz\r\n" },
    ]
    const { envelope } = envelopeOfFolder(folder, { source: source("b-1") })
    expect(envelope.records.map(({ type, external_id }) => `${type}:${external_id}`)).toEqual([
      "person:handle:zorvia",
      "person:email:lena@acme-test.org",
      "message:m-1",
      "message:m-2",
      "event:ev-1",
    ])
    expect(envelope.records[1]?.fields).toEqual({ name: "Lena Ortiz" })
    expect(await ingest(store, envelope, { account: ACCOUNT })).toMatchObject({ created: 5, waiting: [], errors: [] })
    expect(personCount(sql) - before).toBe(2)
  })

  it("imports a meeting whose attendees and organizer are e-mails", async () => {
    const { store, sql } = await recordsFixture(handles)
    const before = personCount(sql)
    const events =
      "external_id,kind,title,started_at,duration,attendees,organizer\r\n" +
      "ev-1,meeting,Quay design review,2026-11-27T10:00:00+01:00,3600," +
      "lena@acme-test.org|ravi@acme-test.org,Lena Ortiz <lena@acme-test.org>\r\n"
    const receipt = await ingest(store, csv(events, "event", "b-1").envelope, { account: ACCOUNT })
    expect(receipt).toMatchObject({ created: 3, refused: 0, waiting: [], errors: [] })
    expect(personCount(sql) - before).toBe(2)
    expect((await store.people.personOf({ provider: "email", id: "lena@acme-test.org" }))?.displayName).toBe(
      "Lena Ortiz",
    )
  })

  it("keeps a bare word, and a value a person row of the folder is keyed by, as a record key", async () => {
    const { store, sql } = await recordsFixture(handles)
    const before = personCount(sql)
    const folder = [
      {
        name: "messages.csv",
        text:
          "external_id,kind,direction,thread,body,sent_at,sender,recipients\r\n" +
          "m-1,chat,in,t-1,Hello,2026-11-20T09:00:00Z,p-mira,tomas@acme-test.org|+34 600 000 001\r\n" +
          "m-2,chat,in,t-1,Hi,2026-11-20T09:10:00Z,tomas@acme-test.org,p-mira\r\n",
      },
      {
        name: "people.csv",
        text: "external_id,name\r\np-mira,Mira Kovac\r\ntomas@acme-test.org,Tomas Reyes\r\n",
      },
    ]
    const { envelope } = envelopeOfFolder(folder, { source: source("b-1") })
    expect(envelope.records.map(({ type, external_id }) => `${type}:${external_id}`)).toEqual([
      "person:phone:+34600000001",
      "person:p-mira",
      "person:tomas@acme-test.org",
      "message:m-1",
      "message:m-2",
    ])
    const receipt = await ingest(store, envelope, { account: ACCOUNT })
    expect(receipt).toMatchObject({ created: 5, refused: 0, waiting: [], errors: [] })
    expect(personCount(sql) - before).toBe(3)
    expect(await store.people.personOf({ provider: "phone", id: "+34600000001" })).toBeTruthy()
  })

  it("refuses a prefixed value that is no identifier at its cell, and a national number without a region", () => {
    const sheet =
      "external_id,kind,direction,thread,body,sent_at,sender\r\n" +
      "m-1,chat,in,t-1,Hello,2026-11-20T09:00:00Z,phone:600 000 001\r\n" +
      "m-2,chat,in,t-1,Hi,2026-11-20T09:10:00Z,email:nobody\r\n"
    const refusals = () => {
      try {
        csv(sheet, "message", "b-1")
      } catch (error) {
        return (error as TableError).errors.map(({ place, message }) => [place, message.split(":")[0]])
      }
      return []
    }
    expect(refusals()).toEqual([
      [{ line: 2, column: "sender" }, "phone"],
      [{ line: 3, column: "sender" }, "email"],
    ])
    const regional = csv(sheet.split("\r\n").slice(0, 2).join("\r\n"), "message", "b-1", { phone_region: "es" })
    expect(regional.envelope.records[0]?.external_id).toBe("phone:+34600000001")
  })

  it("has message and event JSON templates that import as they are", async () => {
    const { store } = await recordsFixture(handles)
    for (const type of ["message", "event"]) {
      const account = `template-${type}`
      const template = JSON.parse(recordTemplate(type, "json", { source: { provider: "import", account } }))
      expect(await ingest(store, template, { account }), type).toMatchObject({
        created: 3,
        refused: 0,
        waiting: [],
        unmatched: [],
        errors: [],
      })
    }
  })
})
