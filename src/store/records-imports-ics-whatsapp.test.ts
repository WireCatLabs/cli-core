import { afterEach, expect, it } from "vitest"
import { ingestIcs, ingestWhatsapp } from "../services/ingest.js"
import { searchAll } from "../services/search-all.js"
import { exportFixture } from "../testing/export-fixtures.js"
import { recordsFixture, type TestStore } from "../testing/records.js"

const handles: { close(): unknown }[] = []
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close()
})

const ME = { provider: "telegram", account: "100" }

const found = async (store: TestStore, text: string) => {
  await store.searchIndex.upkeep()
  return (await searchAll(store, ME, { text, limit: 10, exact: true })).items.map(({ kind, provider, account }) => [
    kind,
    provider,
    account,
  ])
}

const fixture = (name: string) => ({ name, text: exportFixture(name) })

const people = async (store: TestStore, query: string) =>
  (await store.people.list({ query, kind: "all", limit: 10 })).items.map(({ displayName }) => displayName)

it("imports .ics calendars into an import account: events found by words, people by name and e-mail", async () => {
  const { store } = await recordsFixture(handles)
  const files = [fixture("harbour-work.ics"), fixture("planner-export.ics")]
  const options = { provider: "import", account: "calendar", batchId: "b-1" }
  const receipt = await ingestIcs(store, files, options)
  expect(receipt).toMatchObject({ created: 11, refused: 0, waiting: [], unmatched: [], errors: [] })
  expect(receipt.export.map(({ file, line, message }) => [file, line, message.split(":")[0]])).toEqual([
    ["harbour-work.ics", 34, "quay-review-01@acme-test.org"],
    ["harbour-work.ics", 76, "dredging-call@acme-test.org is cancelled"],
    [
      "planner-export.ics",
      42,
      "floating-lunch@acme-test.org has a time with no zone and the calendar names none (X-WR-TIMEZONE)",
    ],
    ["planner-export.ics", 48, "mars-base@acme-test.org"],
  ])

  const events = await store.calendar.events({ from: 0 })
  expect(events.map(({ title }) => title).sort()).toContain("Quay design review")
  expect(await found(store, "breakwater")).toEqual([["event", "import", "calendar"]])
  expect(await people(store, "Ravi")).toEqual(["Menon, Ravi"])
  const ravi = await store.records.get({ ...options, type: "person", externalId: "email:ravi.menon@acme-test.org" })
  expect(await store.people.personOf({ provider: "email", id: "ravi.menon@acme-test.org" })).toMatchObject({
    uid: ravi?.entity?.slice("person:".length),
  })
  const theirs = await store.calendar.events({ personId: Number(ravi?.entity?.split(":")[1]), from: 0 })
  expect(theirs.map(({ title }) => title)).toEqual(["Quay design review"])

  const again = await ingestIcs(store, files, { ...options, batchId: "b-2" })
  expect(again).toMatchObject({ created: 0, updated: 0, unchanged: 11, errors: [] })
})

it("imports WhatsApp chats into an import account: messages found by their words, senders by name", async () => {
  const { store } = await recordsFixture(handles)
  const files = [
    fixture("WhatsApp Chat with Marco Silva.txt"),
    { ...fixture("_chat.txt"), name: "Harbour crew/_chat.txt" },
  ]
  const options = {
    provider: "import",
    account: "whatsapp",
    batchId: "b-1",
    me: "Lena Ortiz",
    timeZone: "Europe/Madrid",
    region: "es" as const,
  }
  const receipt = await ingestWhatsapp(store, files, options)
  expect(receipt).toMatchObject({
    created: 15,
    refused: 0,
    waiting: [],
    unmatched: [],
    errors: [],
    timeZone: "Europe/Madrid",
  })
  expect(await found(store, "breakwater survey")).toEqual([["message", "import", "whatsapp"]])
  expect(await people(store, "Marco")).toEqual(["Marco Silva"])
  expect(await people(store, "Tomas")).toEqual(["Tomas Reyes"])
  const supplier = await store.records.get({ ...options, type: "person", externalId: "whatsapp:+34 612 34 56 78" })
  expect(await store.people.personOf({ provider: "phone", id: "+34612345678" })).toMatchObject({
    uid: supplier?.entity?.slice("person:".length),
  })

  const again = await ingestWhatsapp(store, files, { ...options, batchId: "b-2" })
  expect(again).toMatchObject({ created: 0, updated: 0, unchanged: 15, errors: [] })

  const elsewhere = await ingestWhatsapp(store, files, { ...options, batchId: "b-3", timeZone: "UTC" })
  expect(elsewhere).toMatchObject({ created: 0, updated: 12, unchanged: 3, errors: [] })
})
