import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { sampleMeeting } from "../meetings/testing/index.js"
import { openCache } from "./open.js"
import { openStore } from "./store.js"

const opened: { close(): unknown }[] = []
afterEach(async () => {
  for (const item of opened.splice(0)) await item.close()
})

const fixture = async () => {
  const path = join(mkdtempSync(join(tmpdir(), "meeting-title-hits-")), "store.db")
  const store = await openStore({ path, now: () => 1000 })
  opened.push(store)
  const accountId = await store.accounts.saveAccount({ provider: "example", account: "a" }, { name: "A" })
  const otherId = await store.accounts.saveAccount({ provider: "example", account: "b" }, { name: "B" })
  const save = async (account: number, at: number, title: string, text: string, person = "Alice Example") => {
    const input = sampleMeeting()
    input.meeting.accountId = account
    input.meeting.externalId = `m${account}-${at}`
    input.meeting.startedAt = 1000 + at
    input.meeting.title = title
    input.meeting.series = undefined
    const [participant] = input.participants
    participant.identity = { ...participant.identity, externalId: `p-${person}`, name: person }
    participant.displayName = person
    participant.externalId = `p-${person}`
    input.transcripts[0].rows.splice(0, 1, { ...input.transcripts[0].rows[0], speakerName: null, text })
    input.chat.splice(0)
    input.summaries = []
    const saved = await store.meetings.saveMeeting(input)
    let left: { remaining: number }
    do left = await store.meetings.indexSearch({ accountId: account, limit: 50 })
    while (left.remaining)
    return saved.meeting.id
  }
  return { store, accountId, otherId, save, path }
}

it("finds a meeting by its title after every passage: whole word, then word start, then a piece inside", async () => {
  const { store, accountId, otherId, save } = await fixture()
  const inside = await save(accountId, 1, "AsicMinerValue", "nothing here")
  const whole = await save(accountId, 2, "Miner sync", "nothing here")
  const start = await save(accountId, 3, "Minerals review", "nothing here")
  const passage = await save(accountId, 4, "Weekly", "the miner arrived")
  await save(otherId, 5, "Miner elsewhere", "nothing here")
  const page = await store.meetings.searchHits("miner", { accountId, titles: true })
  expect(page.items.map(({ meetingId, scope }) => [meetingId, scope])).toEqual([
    [passage, "transcript"],
    [whole, "title"],
    [start, "title"],
    [inside, "title"],
  ])
  expect(page.items[1]).toMatchObject({ id: whole, text: "Miner sync", match: "words", matchedWords: ["Miner"] })
  expect(page.coverage.indexing).toBe("ready")
  expect((await store.meetings.searchHits("miner", { accountId })).items.map(({ scope }) => scope)).toEqual([
    "transcript",
  ])
})

it("gives exact: whole title words only, and no title hits to other syntax", async () => {
  const { store, accountId, save } = await fixture()
  const whole = await save(accountId, 1, "Miner sync", "nothing here")
  await save(accountId, 2, "AsicMinerValue", "nothing here")
  const exact = await store.meetings.searchHits("exact:miner", { accountId, titles: true })
  expect(exact.items.map(({ meetingId }) => meetingId)).toEqual([whole])
  for (const query of ["miner OR other", "-other miner", "mine*", "mi"])
    expect((await store.meetings.searchHits(query, { accountId, titles: true })).items).toEqual([])
})

it("finds a meeting by a participant's linked person name, within the chosen account", async () => {
  const { store, accountId, otherId, save } = await fixture()
  const met = await save(accountId, 1, "Weekly", "nothing here", "Zebulon Quartermaine")
  await save(otherId, 2, "Weekly", "nothing here", "Zebulon Quartermaine")
  const page = await store.meetings.searchHits("quarterm", { accountId, titles: true })
  expect(page.items).toMatchObject([{ meetingId: met, scope: "title", text: "Zebulon Quartermaine" }])
})

it("pages from passages into title hits with one cursor", async () => {
  const { store, accountId, save } = await fixture()
  const titled = await save(accountId, 1, "Budget review", "nothing here")
  const spoken = await save(accountId, 2, "Weekly", "the budget is late")
  const seen: [number, string][] = []
  let after: string | undefined
  do {
    const page = await store.meetings.searchHits("budget", {
      accountId,
      titles: true,
      limit: 1,
      ...(after ? { after } : {}),
    })
    for (const { meetingId, scope } of page.items) seen.push([meetingId, scope])
    after = page.nextCursor ?? undefined
  } while (after)
  expect(seen).toEqual([
    [spoken, "transcript"],
    [titled, "title"],
  ])
  await expect(
    store.meetings.searchHits("budget", { accountId, limit: 1, after: (await firstCursor()) as string }),
  ).rejects.toMatchObject({ code: "validation_error" })

  async function firstCursor() {
    return (await store.meetings.searchHits("budget", { accountId, titles: true, limit: 1 })).nextCursor
  }
})

it("finds an old title or name of the chosen account past a thousand newer matches in another (BUG-13)", async () => {
  const { store, accountId, otherId, save, path } = await fixture()
  const titled = await save(accountId, 1, "Harbour review", "nothing here")
  const named = await save(accountId, 2, "Weekly", "nothing here", "Zebulon Harbourne")
  const db = await openCache(path)
  opened.push(db)
  db.exec("BEGIN")
  const meeting = db.prepare(
    "INSERT INTO meetings (account_id, external_id, title, started_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  )
  const person = db.prepare("INSERT INTO persons (name, created_at, updated_at) VALUES (?, ?, ?)")
  for (let at = 0; at < 1001; at++) {
    meeting.run(otherId, `newer-${at}`, `Harbour ${at}`, 10_000 + at, 10_000, 10_000)
    person.run(`Harbourne ${at}`, 10_000 + at, 10_000 + at)
  }
  db.exec("COMMIT")
  const page = await store.meetings.searchHits("harbour", { accountId, titles: true })
  expect(page.items.map(({ meetingId, scope }) => [meetingId, scope])).toEqual(
    expect.arrayContaining([
      [titled, "title"],
      [named, "title"],
    ]),
  )
  expect(page.items.every(({ meetingId }) => meetingId === titled || meetingId === named)).toBe(true)
})
