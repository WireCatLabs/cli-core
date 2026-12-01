import { expect, it } from "vitest"
import { exportFixture as fixture } from "../../testing/export-fixtures.js"
import { envelopeOfGoogleContacts, isGoogleContactsCsv } from "./google-contacts.js"

const SOURCE = { provider: "import", account: "google", batchId: "b-1" }

it("reads the current Google CSV: several values of a cell, organization and title, notes as a document", () => {
  const { envelope, issues } = envelopeOfGoogleContacts(fixture("google-contacts.csv"), { ...SOURCE, region: "es" })
  expect(envelope.options).toEqual({ phone_region: "es" })
  const [harbour, quayside, lena, ravi, note, ...rest] = envelope.records
  expect(rest).toEqual([])
  expect([harbour?.external_id, quayside?.external_id]).toEqual(["org:harbour works", "org:quayside labs"])
  expect(lena).toMatchObject({
    type: "person",
    fields: {
      name: "Lena Ortiz",
      email: ["lena@acme-test.org", "lena.ortiz@acme-test.org"],
      phone: ["+34612345678", "+34612345679"],
      organization: "Harbour Works",
      position: "Harbour Engineer",
      note: "Prefers calls about the breakwater after lunch",
      address: ["Muelle 1\nValencia"],
      labels: ["* myContacts", "Work"],
      birthday: "1990-04-02",
    },
    relations: [{ role: "member-of", type: "organization", external_id: "org:harbour works" }],
  })
  expect(ravi?.fields).toMatchObject({
    name: "Ravi Menon",
    email: ["ravi@acme-test.org"],
    organization: "Quayside Labs",
  })
  expect(note).toMatchObject({
    type: "document",
    fields: { title: "Lena Ortiz", text: "Prefers calls about the breakwater after lunch" },
    relations: [{ role: "about", type: "person", external_id: lena?.external_id }],
  })
  expect(issues).toEqual([
    { file: "contacts.csv", line: 5, message: "a contact with no name, number or address: left out" },
  ])
})

it("keeps a national number as text without a region, and reports it", () => {
  const { envelope, issues } = envelopeOfGoogleContacts(fixture("google-contacts.csv"), SOURCE)
  expect(envelope.records[2]?.fields).toMatchObject({ phone: ["+34612345678"], phone_unread: ["612 345 679"] })
  expect(issues[0]).toEqual({
    file: "contacts.csv",
    line: 2,
    message: "612 345 679 has no country code and no region was given: kept, not matched",
  })
})

it("reads the older Google CSV with numbered organizations", () => {
  const text = fixture("google-contacts-old.csv")
  expect(isGoogleContactsCsv(text)).toBe(true)
  const { envelope, issues } = envelopeOfGoogleContacts(text, SOURCE)
  expect(issues).toEqual([])
  expect(envelope.records.map(({ type, fields }) => [type, fields])).toEqual([
    ["organization", { name: "Pontoon Co" }],
    [
      "person",
      {
        name: "Dana Whitlock",
        phone: ["+447700900456"],
        email: ["dana@acme-test.org"],
        organization: "Pontoon Co",
        title: "Operations Manager",
        position: "Operations Manager",
        note: "Met at the pontoon trials",
        labels: ["* myContacts"],
      },
    ],
    ["document", { title: "Dana Whitlock", text: "Met at the pontoon trials" }],
  ])
})

it("tells a Google CSV from another table and refuses one without its header", () => {
  expect(isGoogleContactsCsv("First Name,Last Name,URL,Connected On\n")).toBe(false)
  expect(isGoogleContactsCsv("Name,Given Name,Family Name\n")).toBe(true)
  expect(envelopeOfGoogleContacts("name,email\nAnn,ann@acme-test.org\n", SOURCE).issues).toEqual([
    {
      file: "contacts.csv",
      line: 1,
      message: "no Google Contacts header (E-mail 1 - Value, Given Name, …): nothing read",
    },
  ])
})
