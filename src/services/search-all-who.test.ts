import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { allHitItem } from "../cli/messenger/search-answers.js"
import { type MessageStore, openStore } from "../store/store.js"
import { exportFixture } from "../testing/export-fixtures.js"
import { envelopeOf, recordsFixture, take, upsert } from "../testing/records.js"
import { syncTracker } from "../tracker/index.js"
import { exampleTrackerRows, fakeTrackerSource } from "../tracker/testing/index.js"
import { ingestIcs } from "./ingest.js"
import { searchAll } from "./search-all.js"

const handles: { close(): unknown }[] = []
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close()
})

const ME = { provider: "telegram", account: "100" }

const shown = async (store: MessageStore, text: string, only: Parameters<typeof searchAll>[2]["only"]) => {
  await store.searchIndex.upkeep()
  const found = await searchAll(store, ME, { text, limit: 10, exact: true, ...(only ? { only } : {}) })
  return found.items.map(allHitItem).map((hit) => ({
    kind: hit.kind,
    title: hit.title,
    sender_name: "sender_name" in hit ? hit.sender_name : undefined,
    sender_is_me: "sender_is_me" in hit ? hit.sender_is_me : undefined,
  }))
}

it("names a call's other side and an imported event's organizer, each under its own kind", async () => {
  const { store } = await recordsFixture(handles)
  await take(
    store,
    envelopeOf(
      [
        upsert("person", "+34600000001", { name: "Vera Calloway", phone: "+34600000001" }),
        upsert(
          "event",
          "c-1",
          { kind: "call", direction: "in", phone: "+34600000001", started_at: "2026-11-03T10:00:00Z", duration: 90 },
          { relations: [{ role: "counterpart", type: "person", external_id: "+34600000001" }] },
        ),
      ],
      { provider: "phone", account: "pixel" },
    ),
    { account: "pixel" },
  )
  await take(
    store,
    envelopeOf(
      [
        upsert("person", "p-1", { name: "Odile Marsh", email: "odile@example.test" }),
        upsert(
          "event",
          "ev-1",
          { kind: "meeting", title: "Lantern budget review", started_at: "2026-11-27T10:00:00+01:00", duration: 3600 },
          { relations: [{ role: "organizer", type: "person", external_id: "p-1" }] },
        ),
      ],
      { provider: "import", account: "planner" },
    ),
    { account: "planner" },
  )

  expect(await shown(store, "incoming", ["events"])).toEqual([
    { kind: "call", title: "+34600000001", sender_name: "Vera Calloway", sender_is_me: false },
  ])
  expect(await shown(store, "lantern", ["events"])).toEqual([
    { kind: "event", title: "Lantern budget review", sender_name: "Odile Marsh", sender_is_me: false },
  ])
})

it("names the organizer an .ics invitation gives", async () => {
  const { store } = await recordsFixture(handles)
  await ingestIcs(store, [{ name: "harbour-work.ics", text: exportFixture("harbour-work.ics") }], {
    provider: "import",
    account: "calendar",
    batchId: "b-1",
  })
  expect(await shown(store, "standup", ["events"])).toContainEqual(
    expect.objectContaining({ kind: "event", sender_name: "Lena Ortiz" }),
  )
})

it("names an issue's assignee and a comment's author", async () => {
  const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "who-")), "store.db") })
  handles.push(store)
  await syncTracker(
    fakeTrackerSource({ rows: exampleTrackerRows() }),
    store,
    { provider: "linear", account: "user-1" },
    {
      now: Date.UTC(2026, 10, 17),
    },
  )
  const found = await shown(store, "migration", ["tracker"])
  expect(found).toContainEqual(expect.objectContaining({ kind: "issue", sender_name: "Bob Builder" }))
  expect(await shown(store, "three accounts", ["tracker"])).toContainEqual(
    expect.objectContaining({ kind: "issue_comment", sender_name: "Bob Builder" }),
  )
})

it("names a note's front-matter author, and gives a short note whole, its first line too", async () => {
  const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "who-")), "store.db") })
  handles.push(store)
  const folder = await store.notes.addFolder({ name: "vault" })
  const text = "2026-11-12 · task «Collect the signed acts» · in progress\nThe acts go to accounting by Friday."
  await store.notes.saveFileNote({
    folderId: folder.id,
    path: "acts.md",
    title: "Acts",
    text,
    frontMatter: { author: "Rhea Talbot" },
  })
  const [hit] = (
    await searchAll(await indexed(store), ME, { text: "accounting", limit: 5, exact: true, only: ["notes"] })
  ).items
  expect(hit && allHitItem(hit)).toMatchObject({ sender_name: "Rhea Talbot", excerpt: text.replace("\n", " ") })
})

it("names whom the owner's own mail went to, and keeps a short mail whole", async () => {
  const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "who-")), "store.db") })
  handles.push(store)
  const mail = { provider: "email", account: "owner@example.test" }
  const accountId = await store.accounts.saveAccount(mail, { name: null })
  const body = `${"The flat insurance renews in August, and the broker wants the signed form back. ".repeat(10)}Thanks.`
  await store.mail.saveThread({
    accountId,
    externalId: "thread-1",
    now: Date.UTC(2026, 7, 2),
    emails: [
      {
        externalId: "<1@example.test>",
        subject: "Flat insurance",
        from: { address: "owner@example.test", name: "Owner" },
        to: [{ address: "senya@example.test", name: "Arseny Volk" }],
        sentAt: Date.UTC(2026, 7, 2),
        receivedAt: Date.UTC(2026, 7, 2),
        bodyText: body,
      },
    ],
  })
  const [hit] = (await searchAll(await indexed(store), ME, { text: "broker", limit: 5, exact: true, only: ["mail"] }))
    .items
  const item = hit && allHitItem(hit)
  expect(item).toMatchObject({ sender_is_me: true, recipients: "Arseny Volk" })
  expect(item?.excerpt).toContain("Thanks.")
})

const indexed = async (store: MessageStore) => {
  await store.searchIndex.upkeep()
  return store
}
