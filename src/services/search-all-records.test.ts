import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { outOfTime } from "../search/lucene/types.js"
import { type MessageStore, openStore } from "../store/store.js"
import { searchAll } from "./search-all.js"
import { RECORD_LANES } from "./search-all-records.js"

const ME = { provider: "notes", account: "internal" }
const opened: MessageStore[] = []

const seeded = async () => {
  const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "search-all-records-")), "store.db") })
  opened.push(store)
  await store.people.add({ name: "Anastasia Harbourne" })
  await store.people.add({ name: "Boris Keel" })
  const tag = await store.knowledge.createTag("harbour")
  await store.knowledge.addVocabularyAlias({ kind: "tag", id: String(tag.id) }, "port")
  await store.knowledge.createTag("ledger")
  await store.knowledge.addProject({ name: "Harbour Bridge", key: "HBR" })
  await store.knowledge.addOrganization({ kind: "company", name: "Northharbour Labs" })
  const note = await store.notes.addNote({ text: "Anastasia moved the harbour review to Fridays" })
  await store.memories.add({
    kind: "preference",
    body: "Anastasia prefers the harbour review on Fridays",
    scope: "work",
    evidence: [note.ref],
    author: "owner",
  })
  await store.searchIndex.upkeep()
  return store
}

const kindsOf = (found: { items: { kind: string; title: string | null }[] }) =>
  found.items.map(({ kind, title }) => `${kind}:${title}`)

afterEach(async () => {
  for (const store of opened.splice(0)) await store.close()
})

describe("search all's lanes of the owner's own records", () => {
  it("**finds people, tags, projects, organizations and memories by their names and words**, whole word first", async () => {
    const store = await seeded()
    const found = await searchAll(store, ME, { text: "harbour", limit: 20, only: [...RECORD_LANES] })
    expect(found.searched).toEqual([...RECORD_LANES])
    expect(kindsOf(found)).toEqual(
      expect.arrayContaining([
        "tag:harbour",
        "own_project:Harbour Bridge",
        "organization:Northharbour Labs",
        "person:Anastasia Harbourne",
        "memory:null",
      ]),
    )
    const tags = found.items.filter(({ kind }) => kind === "tag")
    expect(tags.map(({ title }) => title)).toEqual(["harbour"])
    expect(found.items.flatMap(({ foundBy }) => foundBy).filter((by) => by === "meaning")).toEqual([])
  })

  it("finds a tag by its alias, a project by its key, and a name by a 3+ letter piece inside a word", async () => {
    const store = await seeded()
    const only = ["tags", "projects", "organizations"] as const
    expect(kindsOf(await searchAll(store, ME, { text: "port", limit: 20, only: [...only] }))).toEqual(["tag:harbour"])
    expect(kindsOf(await searchAll(store, ME, { text: "hbr", limit: 20, only: [...only] }))).toEqual([
      "own_project:Harbour Bridge",
    ])
    expect(kindsOf(await searchAll(store, ME, { text: "arbo", limit: 20, only: ["organizations"] }))).toEqual([
      "organization:Northharbour Labs",
    ])
  })

  it("**--quick finds a person from the first letters**, by words only", async () => {
    const store = await seeded()
    const found = await searchAll(store, ME, { text: "bo", limit: 20, only: ["people", "tags"], quick: true })
    expect(kindsOf(found)).toEqual(["person:Boris Keel"])
  })

  it("leaves the store's own records out when --source names accounts, saying why", async () => {
    const store = await seeded()
    const only = ["notes", "people", "tags"] as const
    const found = await searchAll(store, ME, { text: "harbour", limit: 20, only: [...only], source: "notes" })
    expect(found.items.map(({ kind }) => kind)).toEqual(["note"])
    expect(found.skipped.map(({ reason }) => reason)).toEqual(
      expect.arrayContaining(["--source names no people account", "--source names no tags account"]),
    )
  })

  it("--quick reads a misspelled word as typed: no note or memory found by its nearest spelling", async () => {
    const store = await seeded()
    const kinds = async (quick: boolean) =>
      (await searchAll(store, ME, { text: "harbuor", limit: 20, only: ["notes", "memories"], quick })).items.map(
        ({ kind }) => kind,
      )
    expect((await kinds(false)).toSorted()).toEqual(["memory", "note"])
    expect(await kinds(true)).toEqual([])
  })

  it("skips the people and messages lanes when they run out of time, and names them, instead of failing", async () => {
    const store = await seeded()
    // The people lane's own time limit throws the error the mock below stands in for.
    await expect(store.people.list({ query: "harbour", kind: "all", limit: 5, timeLimitMs: -1 })).rejects.toMatchObject(
      {
        code: "timeout",
        details: { reason: "query.time-limit" },
      },
    )
    vi.spyOn(store.people, "list").mockImplementation(async () => outOfTime())
    const found = await searchAll(
      store,
      ME,
      { text: "harbour", limit: 20, only: ["messages", "people", "tags"] },
      {},
      async () => outOfTime(),
    )
    expect(found.searched).toEqual(["tags"])
    expect(found.skipped).toEqual([
      expect.objectContaining({ resource: "messages", code: "timeout", why: "query.time-limit" }),
      expect.objectContaining({ resource: "people", code: "timeout", why: "query.time-limit" }),
    ])
    expect(kindsOf(found)).toEqual(["tag:harbour"])
  })

  it("keeps every word lane when a busy computer makes each clock reading seconds later", async () => {
    const store = await seeded()
    const start = Date.now()
    let readings = 0
    vi.spyOn(Date, "now").mockImplementation(() => start + 3_000 * readings++)
    vi.spyOn(performance, "now").mockImplementation(() => 3_000 * readings++)
    const found = await searchAll(store, ME, {
      text: "harbour",
      limit: 20,
      only: ["notes", "memories", "people", "tags", "messages"],
      quick: true,
      env: {},
    })
    expect(found.skipped).toEqual([])
    expect(found.searched.toSorted()).toEqual(["memories", "messages", "notes", "people", "tags"])
    expect(readings).toBeGreaterThan(1)
  })

  it("gives no word lane more time than the run's deadline leaves, so the lanes after it end with the time limit", async () => {
    const store = await seeded()
    const start = Date.now()
    let readings = 0
    vi.spyOn(Date, "now").mockImplementation(() => start + 3_000 * readings++)
    vi.spyOn(performance, "now").mockImplementation(() => 3_000 * readings++)
    const found = await searchAll(store, ME, {
      text: "harbour",
      limit: 20,
      only: ["notes", "memories", "people", "tags", "messages"],
      quick: true,
      env: {},
      deadline: { endsAt: start + 10_000 },
    })
    expect(found.skipped.length).toBeGreaterThan(0)
    for (const one of found.skipped) {
      expect(one).toMatchObject({ code: "timeout" })
      const limit = /time limit of (\d+(?:\.\d+)?)s/.exec(one.reason)?.[1]
      if (limit === undefined) expect(one.reason).toMatch(/deadline left no time/)
      else expect(Number(limit) * 1000).toBeLessThan(10_000)
    }
    expect(found.skipped.map(({ resource }) => resource)).toContain("messages")
  })

  it("names no word as unmatched when the deadline left its lanes unread", async () => {
    const store = await seeded()
    const found = await searchAll(store, ME, {
      text: "harbour zebrafish",
      limit: 20,
      only: ["notes", "memories", "people", "tags"],
      env: {},
      deadline: { endsAt: Date.now() },
    })
    expect(found.items).toEqual([])
    expect(found.skipped.map(({ code }) => code)).toEqual(["timeout", "timeout", "timeout", "timeout"])
    expect(found.unmatched).toBeUndefined()
  })

  it("**the memories lane answers exact: and body:**, which the name lanes cannot read", async () => {
    const store = await seeded()
    for (const text of ["exact:harbour", "body:/.*harbour.*/"]) {
      const found = await searchAll(store, ME, { text, limit: 20, only: ["memories", "people"], env: {} })
      expect(found.items.map(({ kind }) => kind)).toEqual(["memory"])
      expect(found.searched).toEqual(["memories"])
      expect(found.skipped.map(({ resource }) => resource)).toEqual(["people"])
    }
  })

  it("**says when memories were searched by words only**, as notes and events do", async () => {
    const store = await seeded()
    const found = await searchAll(store, ME, { text: "harbour", limit: 20, only: ["memories"], env: {} })
    expect(found.memories?.by).toBe("words")
    expect(found.memories?.meaningSkipped).toEqual(expect.any(String))
    const exact = await searchAll(store, ME, { text: "harbour", limit: 20, only: ["memories"], exact: true, env: {} })
    expect(exact.memories?.meaningSkipped).toBe("--exact searches words as written")
  })

  it("**a query of dates alone names no lane that reads words only**, unless --only named it", async () => {
    const store = await seeded()
    const text = "date:[2024-03-01 TO 2024-04-01}"
    const quiet = await searchAll(store, ME, { text, limit: 20, env: {} })
    expect(quiet.skipped.filter(({ code }) => code === "validation_error")).toEqual([])
    const named = await searchAll(store, ME, { text, limit: 20, only: ["notes", "people"], named: ["people"], env: {} })
    expect(named.skipped.map(({ resource }) => resource)).toEqual(["people"])
    const words = await searchAll(store, ME, { text: "exact:harbour", limit: 20, only: ["people"], env: {} })
    expect(words.skipped.map(({ resource }) => resource)).toEqual(["people"])
  })
})

describe("search by company (slice 7)", () => {
  const CRM = { provider: "example-crm", account: "portal-a" }

  it("finds people by their company and position, and a company by its domain, with its counts", async () => {
    const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "search-company-")), "store.db") })
    opened.push(store)
    await store.crm.saveOrganizations(CRM, [{ externalId: "1", name: "Acme Test", website: "https://acme-test.org" }])
    await store.crm.savePeople(CRM, [
      {
        externalId: "5",
        name: "Alice Procurement",
        position: "Head of procurement",
        organizations: [{ externalId: "1" }],
      },
      { externalId: "6", name: "Bob Chief", position: "CEO", organizations: [{ externalId: "1" }] },
    ])
    const people = await searchAll(store, ME, { text: "acme", limit: 10, only: ["people"] })
    expect(people.items.map(({ title, text }) => [title, text])).toEqual([
      ["Alice Procurement", "Head of procurement, Acme Test"],
      ["Bob Chief", "CEO, Acme Test"],
    ])
    const ceo = await searchAll(store, ME, { text: "ceo", limit: 10, only: ["people"] })
    expect(kindsOf(ceo)).toEqual(["person:Bob Chief"])
    const byDomain = await searchAll(store, ME, { text: "acme-test.org", limit: 10, only: ["organizations"] })
    expect(byDomain.items.map(({ title, text }) => [title, text])).toEqual([
      ["Acme Test", "acme-test.org · 2 people · 0 open deals"],
    ])
  })
})
