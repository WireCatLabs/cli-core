import { afterEach, expect, it } from "vitest"
import { ingestVcard } from "../services/ingest.js"
import { personContext } from "../services/person-context.js"
import { searchAll } from "../services/search-all.js"
import { envelopeOf, recordsFixture, take, upsert } from "../testing/records.js"

const handles: { close(): unknown }[] = []
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close()
})

const ME = { provider: "telegram", account: "100" }
const LINKEDIN = { provider: "import", account: "linkedin" }
const MIRA = "https://linkedin.com/in/mira-kovac-acme"
const TOMAS = "https://linkedin.com/in/tomas-reyes-acme"

const into = (records: unknown[], { provider, account } = LINKEDIN) =>
  envelopeOf(records, { provider, account, batch: "b-1" })

const linkedinMessage = (id: string, direction: "in" | "out", body: string, at: string, sender?: string) =>
  upsert(
    "message",
    id,
    { kind: "linkedin", direction, thread: "conv-42", subject: "Harbour project", body, sent_at: at },
    {
      relations: [
        ...(sender ? [{ role: "sender", type: "person", external_id: sender }] : []),
        ...["p-mira", "p-tomas"]
          .filter((one) => one !== sender)
          .map((one) => ({ role: "recipients", type: "person", external_id: one })),
      ],
    },
  )

const conversation = [
  upsert("person", "p-mira", { name: "Mira Kovac", profile_url: `${MIRA}/` }),
  upsert("person", "p-tomas", { name: "Tomas Reyes", profile_url: TOMAS.replace("https://", "http://www.") }),
  linkedinMessage("m-1", "in", "Could we review the quay drawings on Friday?", "2026-11-20T09:00:00Z", "p-mira"),
  linkedinMessage("m-2", "in", "Friday works, I will bring the surveys", "2026-11-20T09:30:00Z", "p-tomas"),
  linkedinMessage("m-3", "out", "Great, see you both at ten", "2026-11-20T10:00:00Z"),
]

const indexed = async <S extends { searchIndex: { upkeep(): Promise<unknown> } }>(store: S): Promise<S> => {
  await store.searchIndex.upkeep()
  return store
}

it("imports a LinkedIn conversation as one group chat whose people are found by their profile pages", async () => {
  const { store, sql } = await recordsFixture(handles)
  const earlier = await take(
    store,
    into(
      [upsert("person", "crm-7", { name: "T. Reyes", profile_url: "https://www.LinkedIn.com/in/Tomas-Reyes-Acme" })],
      {
        provider: "import",
        account: "crm",
      },
    ),
    { account: "crm" },
  )
  expect(earlier).toMatchObject({ created: 1, errors: [] })
  const tomas = (await store.records.get({ ...LINKEDIN, account: "crm", type: "person", externalId: "crm-7" }))?.entity

  const receipt = await take(store, into(conversation), { account: LINKEDIN.account })
  expect(receipt).toMatchObject({ created: 5, refused: 0, waiting: [], unmatched: [], errors: [] })
  const person = async (externalId: string) => store.records.get({ ...LINKEDIN, type: "person", externalId })
  expect(await person("p-tomas")).toMatchObject({ entity: tomas, createdEntity: false })
  expect(await person("p-mira")).toMatchObject({ createdEntity: true })

  const db = sql()
  expect(
    db
      .prepare(
        "SELECT c.external_id, c.kind, c.title, c.membership_state, count(m.identity_id) AS members FROM chats c " +
          "JOIN accounts a ON a.id = c.account_id LEFT JOIN chat_members m ON m.chat_id = c.id " +
          "WHERE a.provider = 'import' AND a.external_id = 'linkedin' GROUP BY c.id",
      )
      .all(),
  ).toEqual([
    { external_id: "conv-42", kind: "group", title: "Mira Kovac, T. Reyes", membership_state: "imported", members: 2 },
  ])
  const messages = db
    .prepare(
      "SELECT m.external_id, m.outgoing, m.text, m.source, l.person_id FROM messages m " +
        "LEFT JOIN identity_links l ON l.identity_id = m.sender_identity_id ORDER BY m.external_id",
    )
    .all()
  const id = (ref: string | null | undefined) => Number(ref?.split(":")[1])
  expect(messages).toEqual([
    {
      external_id: "m-1",
      outgoing: 0,
      text: "Harbour project\n\nCould we review the quay drawings on Friday?",
      source: "import:import",
      person_id: id((await person("p-mira"))?.entity),
    },
    expect.objectContaining({ external_id: "m-2", outgoing: 0, person_id: id(tomas) }),
    expect.objectContaining({ external_id: "m-3", outgoing: 1, person_id: null }),
  ])

  const words = async (only?: ["messages"]) =>
    (
      await searchAll(await indexed(store), ME, {
        text: "quay drawings",
        limit: 10,
        exact: true,
        ...(only && { only }),
      })
    ).items.map(({ kind, provider, account }) => [kind, provider, account])
  expect(await words(["messages"])).toEqual([["message", "import", "linkedin"]])
  expect(await words()).toContainEqual(["message", "import", "linkedin"])

  const context = await personContext(store, LINKEDIN, "linkedin/contact/p-mira", {
    now: Date.parse("2026-11-25T00:00:00Z"),
  })
  expect(context.recent.groups.map(({ text }) => text)).toEqual([
    "Harbour project\n\nCould we review the quay drawings on Friday?",
  ])

  const again = await take(store, into(conversation), { account: LINKEDIN.account })
  expect(again).toMatchObject({ created: 0, updated: 0, unchanged: 5, errors: [] })
})

it("keeps two people whose pages differ only in the query apart, and matches a handle within its account only", async () => {
  const { store } = await recordsFixture(handles)
  const people = [
    upsert("person", "f-1", { name: "Ana Silva", profile_url: "https://facebook.com/profile.php?id=1001" }),
    upsert("person", "f-2", { name: "Ana Silva", profile_url: "https://facebook.com/profile.php?id=2002" }),
    upsert("person", "h-1", { name: "Dev Patel", handle: "@DevP" }),
  ]
  expect(await take(store, into(people), { account: LINKEDIN.account })).toMatchObject({ created: 3, errors: [] })
  const entity = async (account: string, externalId: string) =>
    (await store.records.get({ ...LINKEDIN, account, type: "person", externalId }))?.entity
  expect(await entity("linkedin", "f-1")).not.toBe(await entity("linkedin", "f-2"))
  const handle = [upsert("person", "h-9", { name: "D. Patel", handle: "devp" })]
  await take(store, into(handle), { account: LINKEDIN.account })
  await take(store, into(handle, { provider: "import", account: "crm" }), { account: "crm" })
  expect(await entity("linkedin", "h-9")).toBe(await entity("linkedin", "h-1"))
  expect(await entity("crm", "h-9")).not.toBe(await entity("linkedin", "h-1"))
})

it("refuses a role of another kind instead of dropping it", async () => {
  const { store } = await recordsFixture(handles)
  const receipt = await take(
    store,
    into([
      upsert("person", "p-1", { name: "Lena Ortiz", email: "lena@acme-test.org" }),
      upsert(
        "message",
        "x-1",
        { kind: "chat", direction: "in", thread: "t-1", body: "hi", sent_at: "2026-11-01T09:00:00Z" },
        { relations: [{ role: "counterpart", type: "person", external_id: "p-1" }] },
      ),
      upsert(
        "event",
        "x-2",
        { kind: "meeting", title: "Review", started_at: "2026-11-01T09:00:00Z" },
        { relations: [{ role: "counterpart", type: "person", external_id: "p-1" }] },
      ),
    ]),
    { account: LINKEDIN.account },
  )
  expect(receipt.errors.map(({ key, message }) => [key, message])).toEqual([
    ["message-x-1", "counterpart is no role of a chat"],
    ["event-x-2", "counterpart is no role of a meeting"],
  ])
})

it("lands a meeting with two attendees in the account's calendar, listed under each person", async () => {
  const { store, sql } = await recordsFixture(handles)
  const receipt = await take(
    store,
    into([
      upsert("person", "p-1", { name: "Lena Ortiz", email: "lena@acme-test.org" }),
      upsert("person", "p-2", { name: "Ravi Menon", email: "Ravi@acme-test.org" }),
      upsert(
        "event",
        "ev-1",
        {
          kind: "meeting",
          title: "Quay design review",
          started_at: "2026-11-27T10:00:00+01:00",
          duration: 3600,
          location: "Harbour office",
          rrule: "FREQ=WEEKLY;COUNT=4",
        },
        {
          relations: [
            { role: "attendees", type: "person", external_id: "p-1" },
            { role: "attendees", type: "person", external_id: "p-2" },
            { role: "organizer", type: "person", external_id: "p-1" },
          ],
        },
      ),
    ]),
    { account: LINKEDIN.account },
  )
  expect(receipt).toMatchObject({ created: 3, errors: [], waiting: [] })
  const ref = (await store.records.get({ ...LINKEDIN, type: "event", externalId: "ev-1" }))?.entity
  const db = sql()
  const start = Date.parse("2026-11-27T09:00:00Z")
  expect(
    db
      .prepare(
        "SELECT e.title, e.starts_at, e.ends_at, ce.location, c.external_id AS calendar FROM events e " +
          "JOIN calendar_entries ce ON ce.event_id = e.id JOIN calendars c ON c.id = ce.calendar_id",
      )
      .all(),
  ).toEqual([
    {
      title: "Quay design review",
      starts_at: start,
      ends_at: start + 3_600_000,
      location: "Harbour office",
      calendar: "imported",
    },
  ])
  for (const externalId of ["p-1", "p-2"]) {
    const entity = (await store.records.get({ ...LINKEDIN, type: "person", externalId }))?.entity
    const events = await store.calendar.events({ personId: Number(entity?.split(":")[1]), from: 0 })
    expect(events.map(({ title }) => title)).toEqual(["Quay design review"])
  }
  expect(
    db.prepare("SELECT role FROM links WHERE from_type = 'event' AND source = 'import' ORDER BY role").all(),
  ).toEqual([{ role: "attendee" }, { role: "organizer" }])
  expect(ref).toMatch(/^event:/)
})

it("asks a phone only of an SMS, a thread of any other message and a title of a meeting", async () => {
  const { store } = await recordsFixture(handles)
  const receipt = await take(
    store,
    into([
      upsert("message", "x-1", { kind: "sms", direction: "in", body: "a", sent_at: "2026-11-01T09:00:00Z" }),
      upsert("message", "x-2", { kind: "chat", direction: "in", body: "a", sent_at: "2026-11-01T09:00:00Z" }),
      upsert("message", "x-3", {
        kind: "email",
        direction: "out",
        thread: "t",
        body: "a",
        sent_at: "2026-11-01T09:00:00Z",
      }),
      upsert("event", "e-1", { kind: "meeting", started_at: "2026-11-01T09:00:00Z" }),
      upsert("event", "e-2", { kind: "call", started_at: "2026-11-01T09:00:00Z" }),
    ]),
    { account: LINKEDIN.account },
  )
  expect(receipt.errors.map(({ key, message }) => [key, message])).toEqual([
    ["message-x-1", "fields.phone is required when kind is sms"],
    ["message-x-2", "fields.thread is required when kind is chat"],
    ["event-e-1", "fields.title is required when kind is meeting"],
    ["event-e-2", "fields.phone is required when kind is call"],
  ])
  expect(receipt.created).toBe(1)
})

it("refuses a LinkedIn message under telegram, and an event moved to another calendar", async () => {
  const { store } = await recordsFixture(handles)
  const refused = await take(store, into(conversation.slice(2, 3), { provider: "telegram", account: "100" }), {
    account: "100",
  })
  expect(refused.errors.map(({ code }) => code)).toEqual(["record.provider-not-imported"])
  const meeting = (calendar?: string) =>
    upsert("event", "ev-9", {
      kind: "calendar",
      title: "Sailing club",
      started_at: "2026-12-05T00:00:00Z",
      all_day: true,
      ...(calendar ? { calendar } : {}),
    })
  expect(await take(store, into([meeting()]), { account: LINKEDIN.account })).toMatchObject({ created: 1 })
  const moved = await take(store, into([meeting("family")]), { account: LINKEDIN.account })
  expect(moved.errors.map(({ code }) => code)).toEqual(["record.moved"])
})

it("imports a vCard into an import account, its NOTE found by a search", async () => {
  const { store } = await recordsFixture(handles)
  const card = [
    "BEGIN:VCARD",
    "VERSION:3.0",
    "UID:card-lena",
    "FN:Lena Ortiz",
    "EMAIL:lena@acme-test.org",
    "TITLE:Harbour engineer",
    "NOTE:Prefers calls about the breakwater after lunch",
    "END:VCARD",
  ].join("\r\n")
  const receipt = await ingestVcard(store, card, { provider: "import", account: "contacts", batchId: "b-1" })
  expect(receipt).toMatchObject({ created: 2, errors: [], vcard: [] })
  const found = await searchAll(await indexed(store), ME, { text: "breakwater", limit: 10, exact: true })
  expect(found.items.map(({ kind, provider, account }) => [kind, provider, account])).toEqual([
    ["document", "import", "contacts"],
  ])
})
