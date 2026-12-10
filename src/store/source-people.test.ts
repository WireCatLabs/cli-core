import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import type { CodeSource } from "../code/source.js"
import { syncCode } from "../code/sync.js"
import { exampleCodeRows, fakeCodeSource } from "../code/testing/index.js"
import type { CodeRecords, CodeStream } from "../domain/code.js"
import { searchAll } from "../services/search-all.js"
import { seedCodeStore } from "../testing/code-store.js"
import { syncTracker } from "../tracker/sync.js"
import { exampleTrackerRows, fakeTrackerSource } from "../tracker/testing/index.js"
import type { CacheDatabase } from "./driver.js"
import type { MessageStore } from "./message-store.js"
import { MIGRATIONS, migrate } from "./migrations.js"
import { openCache } from "./open.js"
import { openStore } from "./store.js"
import { rollBackTo } from "./testing/older-store.js"

const LINEAR = { provider: "linear", account: "acme" }
const GITHUB = { provider: "github", account: "acme" }
const NOW = Date.UTC(2026, 0, 20)

const opened: { store: MessageStore; database: CacheDatabase }[] = []
afterEach(async () => {
  for (const { store, database } of opened.splice(0)) {
    database.close()
    await store.close()
  }
})

const storeAt = async (path = join(mkdtempSync(join(tmpdir(), "source-people-")), "store.db")) => {
  const store = await openStore({ path, now: () => NOW })
  const database = await openCache(path)
  opened.push({ store, database })
  const rows = () =>
    database
      .prepare(
        "SELECT person_id, identity_id, subject_type, subject_id, role, occurred_at, scope, account_id " +
          "FROM involvements ORDER BY subject_type, subject_id, role, person_id, occurred_at",
      )
      .all()
  const sameAsRebuild = () => {
    store.involvements.drain()
    const drained = rows()
    store.involvements.rebuild()
    expect(drained).toEqual(rows())
    return drained
  }
  const personOf = async (provider: string, id: string) => Number((await store.people.personOf({ provider, id }))?.uid)
  return { store, database, path, rows, sameAsRebuild, personOf }
}

const listAll = async <S extends CodeStream>(source: CodeSource, stream: S, repository: string | null) => {
  const items: CodeRecords[S][] = []
  let page: string | undefined
  for (;;) {
    const answer = await source.changes(stream, { repository }, null, page)
    if ("reset" in answer) throw new Error("reset")
    items.push(...answer.items)
    if (!answer.hasMore) return items
    page = answer.nextCursor
  }
}

const saveCode = async (store: MessageStore) => {
  const source = fakeCodeSource({ repositories: exampleCodeRows() })
  await store.code.save(GITHUB, "repositories", null, await listAll(source, "repositories", null), NOW)
  for (const { repository } of await source.scopes("changes"))
    for (const stream of ["changes", "reviews", "comments"] as const)
      await store.code.save(GITHUB, stream, repository, await listAll(source, stream, repository), NOW)
}

it("**an issue's and a change's people take part in them**, and the queue ends where a full rebuild ends", async () => {
  const { store, database, sameAsRebuild, personOf } = await storeAt()
  // The issue and its comment come before their users: saving the users queues them again.
  await store.tracker.save(
    LINEAR,
    "issue",
    [{ externalId: "issue-1", title: "Synthetic bug", creator: "u-1", assignee: "u-2", createdAt: 100 }],
    NOW,
  )
  await store.tracker.save(
    LINEAR,
    "comment",
    [{ externalId: "c-1", issue: "issue-1", body: "Seen it", author: "u-2", createdAt: 200 }],
    NOW,
  )
  await store.tracker.save(
    LINEAR,
    "user",
    [
      { externalId: "u-1", name: "Ana Synthetic", handle: "ana" },
      { externalId: "u-2", name: "Ben Synthetic", handle: "ben" },
    ],
    NOW,
  )
  const [ana, ben] = [await personOf("linear", "u-1"), await personOf("linear", "u-2")]
  expect(
    store.involvements.forPerson(ben).map(({ subjectType, role, occurredAt }) => [subjectType, role, occurredAt]),
  ).toEqual([
    ["tracker_item", "commenter", 200],
    ["tracker_item", "assignee", 100],
  ])
  expect(store.involvements.forPerson(ana)).toMatchObject([{ subjectType: "tracker_item", role: "creator" }])
  sameAsRebuild()

  await store.tracker.save(LINEAR, "issue", [{ externalId: "issue-1", title: "Synthetic bug", assignee: "u-1" }], NOW)
  expect(sameAsRebuild().filter((row) => row.person_id === ana)).toMatchObject([
    { role: "assignee" },
    { role: "creator" },
  ])
  await store.tracker.save(
    LINEAR,
    "comment",
    [{ externalId: "c-1", issue: "issue-1", body: "Seen it", author: "u-2", deleted: true }],
    NOW,
  )
  expect(sameAsRebuild().filter((row) => row.person_id === ben)).toEqual([])

  await saveCode(store)
  const roles = sameAsRebuild()
    .filter((row) => row.subject_type === "code_change")
    .map((row) => row.role)
  expect(new Set(roles)).toEqual(new Set(["author", "reviewer", "commenter"]))
  const reviewer = await personOf("github", "user-ben")
  expect(store.involvements.forPerson(reviewer).map(({ role }) => role)).toEqual(
    expect.arrayContaining(["reviewer", "commenter", "author"]),
  )

  database.prepare("UPDATE accounts SET scope = 'work'").run()
  expect(sameAsRebuild().every((row) => row.scope === "work")).toBe(true)
  database.prepare("UPDATE code_reviews SET deleted_at = 1").run()
  expect(sameAsRebuild().some((row) => row.role === "reviewer")).toBe(false)
  expect(store.involvements.drain()).toEqual({ recomputed: 0, pending: 0 })
})

it("**a tracker user joins the mail person of its address**, who gains its issues; the rest stay off `people list`", async () => {
  const { store, personOf } = await storeAt()
  await store.people.savePeople({ provider: "email", account: "me@example.test" }, [
    { id: "dana@example.test", name: "Dana Mail", email: "dana@example.test" },
  ])
  const dana = await personOf("email", "dana@example.test")
  await store.tracker.save(
    LINEAR,
    "user",
    [
      { externalId: "u-1", name: "Dana Linear", email: "DANA@example.test" },
      { externalId: "u-2", name: "Eve Synthetic" },
    ],
    NOW,
  )
  await store.tracker.save(
    LINEAR,
    "issue",
    [{ externalId: "issue-1", title: "Synthetic bug", creator: "u-1", assignee: "u-2", createdAt: 100 }],
    NOW,
  )
  expect(await personOf("linear", "u-1")).toBe(dana)
  expect(store.involvements.forPerson(dana)).toMatchObject([{ subjectType: "tracker_item", role: "creator" }])
  expect(await store.tracker.people(LINEAR, ["u-1", "u-2"])).toEqual([
    { user: "u-1", person: `person:${dana}`, name: expect.any(String) },
    { user: "u-2", person: `person:${await personOf("linear", "u-2")}`, name: "Eve Synthetic" },
  ])

  const eve = `person:${await personOf("linear", "u-2")}`
  const all = await store.people.list({ kind: "all", limit: 50 })
  expect(all.items.find((one) => one.person === eve)?.kind).toBe("stranger")
  const shown = await store.people.list({ limit: 50 })
  expect(shown.items.map((one) => one.person)).not.toContain(eve)
})

it("**a tracker or code sync links the user it signs in as to the owner**; a colleague stays a stranger", async () => {
  const { store, personOf } = await storeAt()
  const owner = Number((await store.people.owner())?.uid)
  const tracker = { provider: "fake-tracker", account: "acme" }
  await syncTracker(fakeTrackerSource({ rows: exampleTrackerRows(), self: "user-1" }), store, tracker, { now: NOW })
  expect(await personOf("fake-tracker", "user-1")).toBe(owner)
  expect(await personOf("fake-tracker", "user-2")).not.toBe(owner)
  expect(store.involvements.forPerson(owner).some((one) => one.subjectType === "tracker_item")).toBe(true)

  const code = { provider: "fake-code", account: "acme" }
  const source = fakeCodeSource({ repositories: exampleCodeRows(), self: "user-ana" })
  await syncCode(source, store, code, { now: NOW })
  expect(await personOf("fake-code", "user-ana")).toBe(owner)
  expect(await personOf("fake-code", "user-ben")).not.toBe(owner)
})

it("keeps a tracker's or code source's stranger out of the person lane of `search all`, not a mail person", async () => {
  const { store, personOf } = await storeAt()
  // An address at a reserved domain marks test data, which every list hides.
  await store.people.savePeople({ provider: "email", account: "me@zynth.org" }, [
    { id: "zoe@zynth.org", name: "Zoe Zynthetic", email: "zoe@zynth.org" },
  ])
  await store.tracker.save(
    LINEAR,
    "user",
    [
      { externalId: "u-1", name: "Eve Zynthetic" },
      { externalId: "u-2", name: "Ida Zynthetic", email: "ida@zynth.org" },
      { externalId: "u-3", name: "Zoe Zynthetic", email: "zoe@zynth.org" },
    ],
    NOW,
  )
  await saveCode(store)
  const people = async (text: string) =>
    (
      await searchAll(store, { provider: "notes", account: "internal" }, { text, limit: 20, only: ["people"] })
    ).items.map((item) => item.ref)
  const zoe = `person:${await personOf("email", "zoe@zynth.org")}`
  expect(await people("Zynthetic")).toEqual([zoe])
  expect(await people("Synthetic ana")).toEqual([])
  expect((await store.people.list({ kind: "all", query: "Zynthetic", limit: 20 })).items).toHaveLength(3)
})

it("**only proposes a source's person and a contact who share a name**; two contacts still merge", async () => {
  const { store, personOf } = await storeAt()
  const TG = { provider: "telegram", account: "1" }
  await store.people.savePeople(TG, [
    { id: "71", name: "Nora Zynthetic" },
    { id: "72", name: "Nora Zynthetic" },
  ])
  await store.tracker.save(LINEAR, "user", [{ externalId: "u-1", name: "Nora Zynthetic" }], NOW)
  await store.people.savePeople({ provider: "google-drive", account: "me" }, [{ id: "d-1", name: "Nora Zynthetic" }])
  await store.content.save(
    { provider: "wordpress", account: "blog" },
    "author",
    [{ externalId: "9", name: "Nora Zynthetic" }],
    NOW,
  )
  const sources = [
    await personOf("linear", "u-1"),
    await personOf("google-drive", "d-1"),
    await personOf("wordpress", "blog/author/9"),
  ]

  const scan = await store.people.scanMatches({ full: true })

  const contact = await personOf("telegram", "71")
  expect(await personOf("telegram", "72")).toBe(contact)
  expect(new Set([...sources, contact]).size).toBe(4)
  expect([
    await personOf("linear", "u-1"),
    await personOf("google-drive", "d-1"),
    await personOf("wordpress", "blog/author/9"),
  ]).toEqual(sources)
  const pairs = scan.proposed.filter(({ signal }) => signal === "name").map(({ persons }) => [...persons].sort())
  for (const source of sources) expect(pairs).toContainEqual([String(source), String(contact)].sort())
  expect(pairs).toHaveLength(6)
})

it("keeps in the person lane of `search all` a tracker user the owner marked, a nameless one too", async () => {
  const { store, database, personOf } = await storeAt()
  await store.tracker.save(
    LINEAR,
    "user",
    [
      { externalId: "u-1", name: "" },
      { externalId: "u-2", name: "Ola Zynthetic" },
    ],
    NOW,
  )
  await store.people.setContactAlias(LINEAR, "u-1", "Quill Zynthetic")
  const people = async (text: string) =>
    (
      await searchAll(store, { provider: "notes", account: "internal" }, { text, limit: 20, only: ["people"] })
    ).items.map((item) => item.ref)
  expect(await people("Quill")).toEqual([`person:${await personOf("linear", "u-1")}`])
  expect(await people("Ola")).toEqual([])

  const ola = await personOf("linear", "u-2")
  database
    .prepare(
      "INSERT INTO notes (notable_type, notable_id, body, created_at, updated_at) VALUES ('person', ?, 'met', 0, 0)",
    )
    .run(ola)
  expect(await people("Ola")).toEqual([`person:${ola}`])
})

it("queues a tracker user's issues again when its identity is linked anew, as a rebuild finds them", async () => {
  const { store, database, sameAsRebuild, personOf } = await storeAt()
  await store.tracker.save(LINEAR, "user", [{ externalId: "u-1", name: "Ana Synthetic" }], NOW)
  await store.tracker.save(
    LINEAR,
    "issue",
    [{ externalId: "issue-1", title: "Synthetic bug", creator: "u-1", createdAt: 100 }],
    NOW,
  )
  await store.tracker.save(
    LINEAR,
    "comment",
    [{ externalId: "c-1", issue: "issue-1", body: "Seen it", author: "u-1", createdAt: 200 }],
    NOW,
  )
  const ana = await personOf("linear", "u-1")
  const identity = Number(
    database.prepare("SELECT id FROM identities WHERE provider = 'linear' AND external_id = 'u-1'").get()?.id,
  )
  const link = database.prepare("SELECT * FROM identity_links WHERE identity_id = ?").get(identity) ?? {}
  database.prepare("DELETE FROM identity_links WHERE identity_id = ?").run(identity)
  expect(store.involvements.forPerson(ana)).toEqual([])
  const columns = Object.keys(link)
  database
    .prepare(`INSERT INTO identity_links (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
    .run(...(Object.values(link) as (string | number | null)[]))
  expect(sameAsRebuild().map((row) => row.role)).toEqual(["commenter", "creator"])
})

it("only proposes the sign-in's user to the owner when its address is a correspondent a mailbox has seen", async () => {
  const { store, personOf } = await storeAt()
  const owner = Number((await store.people.owner())?.uid)
  await store.people.savePeople({ provider: "email", account: "me@example.test" }, [
    { id: "cleo@example.test", name: "Cleo Colleague", email: "cleo@example.test" },
  ])
  await store.tracker.save(
    LINEAR,
    "user",
    [{ externalId: "u-9", name: "Cleo Colleague", email: "cleo@example.test" }],
    NOW,
  )
  expect(await store.people.linkToOwnerByRule({ provider: "linear", id: "u-9" })).toBe(false)
  expect(await personOf("linear", "u-9")).not.toBe(owner)
  expect(await personOf("linear", "u-9")).toBe(await personOf("email", "cleo@example.test"))
})

it("rolls version 93 back to the triggers, indexes and settings version 92 has", async () => {
  const schema = (database: CacheDatabase) =>
    database
      .prepare("SELECT type, name, sql FROM sqlite_master WHERE type IN ('trigger', 'index') ORDER BY type, name")
      .all()
  const settings = (database: CacheDatabase) => database.prepare("SELECT key FROM store_settings ORDER BY key").all()
  const older = await openCache(join(mkdtempSync(join(tmpdir(), "source-people-")), "store.db"))
  const rolled = await openCache(join(mkdtempSync(join(tmpdir(), "source-people-")), "store.db"))
  try {
    for (const database of [older, rolled]) {
      migrate(database, { migrations: MIGRATIONS.filter(({ version }) => version <= 92) })
      database.exec(
        "INSERT INTO accounts (provider, external_id, created_at, updated_at) VALUES ('linear', 'acme', 0, 0);" +
          "INSERT INTO tracker_items (account_id, kind, external_id, title, title_folded, normalized_text, data, " +
          "synced_at) SELECT id, 'user', 'u-1', 'Ana', 'ana', '', '{}', 0 FROM accounts",
      )
    }
    migrate(rolled)
    expect(settings(rolled)).toContainEqual({ key: "source_people_to_fill" })
    rollBackTo(rolled, 93)
    expect(schema(rolled)).toEqual(schema(older))
    expect(settings(rolled)).toEqual(settings(older))
  } finally {
    older.close()
    rolled.close()
  }
})

it("**purging the accounts leaves no person, identity or involvement of theirs behind**", async () => {
  const { store, database } = await storeAt()
  const count = (sql: string) => Number(database.prepare(sql).get()?.n)
  const persons = count("SELECT count(*) AS n FROM persons")
  await store.tracker.save(LINEAR, "user", [{ externalId: "u-1", name: "Ana Synthetic" }], NOW)
  await store.tracker.save(LINEAR, "issue", [{ externalId: "issue-1", title: "Synthetic bug", creator: "u-1" }], NOW)
  await saveCode(store)
  expect(count("SELECT count(*) AS n FROM involvements")).toBeGreaterThan(0)

  await store.accounts.purge(LINEAR)
  await store.accounts.purge(GITHUB)
  store.involvements.drain()
  expect(count("SELECT count(*) AS n FROM involvements")).toBe(0)
  expect(count("SELECT count(*) AS n FROM involvement_pending")).toBe(0)
  expect(count("SELECT count(*) AS n FROM identities WHERE provider IN ('linear', 'github')")).toBe(0)
  expect(count("SELECT count(*) AS n FROM persons")).toBe(persons)
  expect(database.prepare("SELECT * FROM pragma_foreign_key_check").all()).toEqual([])
})

it("**a store from before version 93 makes people of its tracker users and code actors** on its first open", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "source-people-")), "store.db")
  const seeding = await openCache(path)
  migrate(seeding, { migrations: MIGRATIONS.filter(({ version }) => version <= 92) })
  seedCodeStore(seeding, { revisions: 20, changes: 20, releasesPerRepository: 1 })
  seeding.exec(
    "INSERT INTO accounts (provider, external_id, created_at, updated_at) VALUES ('linear', 'acme', 0, 0);" +
      "INSERT INTO tracker_items (account_id, kind, external_id, title, title_folded, normalized_text, data, " +
      "synced_at) SELECT id, 'user', 'u-1', 'Ana Synthetic', 'ana synthetic', '', " +
      `'{"externalId":"u-1","name":"Ana Synthetic"}', 0 FROM accounts WHERE provider = 'linear';` +
      "INSERT INTO tracker_items (account_id, kind, external_id, title, title_folded, normalized_text, data, " +
      "source_created_at, synced_at) SELECT id, 'issue', 'issue-9', 'Synthetic', 'synthetic', '', " +
      `'{"externalId":"issue-9","title":"Synthetic","creator":"u-1"}', 5, 0 FROM accounts WHERE provider = 'linear';`,
  )
  seeding.close()

  const { store, database, rows, personOf } = await storeAt(path)
  expect(database.prepare("SELECT 1 FROM store_settings WHERE key = 'source_people_to_fill'").get()).toBeUndefined()
  expect(store.involvements.forPerson(await personOf("linear", "u-1"))).toMatchObject([
    { subjectType: "tracker_item", role: "creator", occurredAt: 5 },
  ])
  expect(
    Number(
      database
        .prepare(
          "SELECT count(*) AS n FROM code_identities ci JOIN identities i ON i.provider = 'github' " +
            "AND i.external_id = ci.external_id WHERE ci.kind IN ('user', 'bot')",
        )
        .get()?.n,
    ),
  ).toBeGreaterThan(0)
  store.involvements.drain()
  const drained = rows()
  expect(drained.some((row) => row.subject_type === "code_change")).toBe(true)
  store.involvements.rebuild()
  expect(rows()).toEqual(drained)
})

const SITE = { provider: "wordpress", account: "blog.example.test" }

it("**a site's authors are people who wrote its posts**; one with a known address joins that person", async () => {
  const { store, sameAsRebuild, personOf } = await storeAt()
  await store.people.savePeople({ provider: "email", account: "me@example.test" }, [
    { id: "rita@example.test", name: "Rita Mail", email: "rita@example.test" },
  ])
  const rita = await personOf("email", "rita@example.test")
  await store.content.save(
    SITE,
    "post",
    [{ externalId: "p-1", title: "Synthetic post", status: "published", authors: ["7", "8"], publishedAt: 300 }],
    NOW,
  )
  await store.content.save(
    SITE,
    "author",
    [
      { externalId: "7", name: "Rita Writer", email: "RITA@example.test" },
      { externalId: "8", name: "Sam Synthetic" },
    ],
    NOW,
  )
  const sam = await personOf("wordpress", "blog.example.test/author/8")
  expect(await personOf("wordpress", "blog.example.test/author/7")).toBe(rita)
  for (const person of [rita, sam])
    expect(store.involvements.forPerson(person)).toMatchObject([
      { subjectType: "post", role: "author", occurredAt: 300 },
    ])
  sameAsRebuild()
  expect(await store.content.people(SITE, ["7", "8"])).toEqual([
    { author: "7", person: `person:${rita}`, name: "Rita Mail" },
    { author: "8", person: `person:${sam}`, name: "Sam Synthetic" },
  ])
  expect((await store.people.list({ limit: 50 })).items.map((one) => one.person)).not.toContain(`person:${sam}`)

  await store.content.save(SITE, "post", [{ externalId: "p-1", status: "published", authors: ["8"] }], NOW)
  expect(sameAsRebuild().filter((row) => row.person_id === rita)).toEqual([])
})

it("keeps apart the authors two sites number alike", async () => {
  const { store, sameAsRebuild, personOf } = await storeAt()
  const OTHER = { provider: "wordpress", account: "other.example.test" }
  for (const [site, name] of [
    [SITE, "Ada Synthetic"],
    [OTHER, "Bob Synthetic"],
  ] as const) {
    await store.content.save(site, "author", [{ externalId: "1", name }], NOW)
    await store.content.save(site, "post", [{ externalId: "p-1", status: "published", authors: ["1"] }], NOW)
  }
  const ada = await personOf("wordpress", "blog.example.test/author/1")
  const bob = await personOf("wordpress", "other.example.test/author/1")
  expect(ada).not.toBe(bob)
  expect(store.involvements.forPerson(ada)).toHaveLength(1)
  expect(store.involvements.forPerson(bob)).toHaveLength(1)
  expect(await store.content.people(OTHER, ["1"])).toEqual([
    { author: "1", person: `person:${bob}`, name: "Bob Synthetic" },
  ])
  sameAsRebuild()
})

it("rolls version 94 back to the triggers and settings version 93 has", async () => {
  const schema = (database: CacheDatabase) =>
    database
      .prepare("SELECT type, name, sql FROM sqlite_master WHERE type IN ('trigger', 'index') ORDER BY type, name")
      .all()
  const settings = (database: CacheDatabase) => database.prepare("SELECT key FROM store_settings ORDER BY key").all()
  const older = await openCache(join(mkdtempSync(join(tmpdir(), "source-people-")), "store.db"))
  const rolled = await openCache(join(mkdtempSync(join(tmpdir(), "source-people-")), "store.db"))
  try {
    for (const database of [older, rolled]) {
      migrate(database, { migrations: MIGRATIONS.filter(({ version }) => version <= 93) })
      database.exec(
        "INSERT INTO accounts (provider, external_id, created_at, updated_at) VALUES ('wordpress', 'blog', 0, 0);" +
          "INSERT INTO content_authors (account_id, external_id, name, data, synced_at) " +
          `SELECT id, '7', 'Rita', '{"externalId":"7","name":"Rita"}', 0 FROM accounts`,
      )
    }
    migrate(rolled)
    expect(settings(rolled)).toContainEqual({ key: "content_people_to_fill" })
    rollBackTo(rolled, 94)
    expect(schema(rolled)).toEqual(schema(older))
    expect(settings(rolled)).toEqual(settings(older))
  } finally {
    older.close()
    rolled.close()
  }
})

it("**a store from before version 94 makes people of its content authors** on its first open", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "source-people-")), "store.db")
  const seeding = await openCache(path)
  migrate(seeding, { migrations: MIGRATIONS.filter(({ version }) => version <= 93) })
  seeding.exec(
    "INSERT INTO accounts (provider, external_id, created_at, updated_at) VALUES ('wordpress', 'blog', 0, 0);" +
      "INSERT INTO content_authors (account_id, external_id, name, data, synced_at) " +
      `SELECT id, '7', 'Rita Synthetic', '{"externalId":"7","name":"Rita Synthetic"}', 0 FROM accounts;` +
      "INSERT INTO content_posts (account_id, external_id, type, title_folded, content_hash, status, " +
      "published_at, normalized_text, data, synced_at) SELECT id, 'p-1', 'post', 'synthetic', 'h', 'published', 5, " +
      `'', '{"externalId":"p-1","status":"published","authors":["7"]}', 0 FROM accounts`,
  )
  seeding.close()

  const { store, database, rows, personOf } = await storeAt(path)
  expect(database.prepare("SELECT 1 FROM store_settings WHERE key = 'content_people_to_fill'").get()).toBeUndefined()
  expect(store.involvements.forPerson(await personOf("wordpress", "blog/author/7"))).toMatchObject([
    { subjectType: "post", role: "author", occurredAt: 5 },
  ])
  const drained = rows()
  store.involvements.rebuild()
  expect(rows()).toEqual(drained)
})
