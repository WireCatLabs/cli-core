import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { sampleMeeting } from "../meetings/testing/index.js"
import type { CacheDatabase } from "./driver.js"
import { openCache } from "./open.js"
import { type AccountKey, type MessageStore, openStore, orphanPointers } from "./store.js"

const opened: { close(): unknown }[] = []
afterEach(async () => {
  for (const handle of opened.splice(0)) await handle.close()
})

const MAIL_A: AccountKey = { provider: "email", account: "alice@example.com" }
const MAIL_B: AccountKey = { provider: "email", account: "bob@example.com" }
const TG: AccountKey = { provider: "tg", account: "1" }
const TG_2: AccountKey = { provider: "tg", account: "2" }
const MEET_A: AccountKey = { provider: "example", account: "meet-a" }
const MEET_B: AccountKey = { provider: "example", account: "meet-b" }
const PORTAL_A: AccountKey = { provider: "example-crm", account: "portal-a" }
const PORTAL_B: AccountKey = { provider: "example-crm", account: "portal-b" }
const MODEL = "test:model:2"

const tablesWithAccount = (db: CacheDatabase): string[] =>
  db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%'")
    .all()
    .map(({ name }) => String(name))
    .filter((table) =>
      db
        .prepare(`PRAGMA table_info(${JSON.stringify(table)})`)
        .all()
        .some(({ name }) => name === "account_id"),
    )

/** Rows per table that name an account other than `purged`: what a purge must leave exactly as it was. */
const others = (db: CacheDatabase, purged: number) =>
  Object.fromEntries(
    tablesWithAccount(db).map((table) => [
      table,
      Number(db.prepare(`SELECT count(*) AS n FROM ${JSON.stringify(table)} WHERE account_id IS NOT ?`).get(purged)?.n),
    ]),
  )

const leftovers = (db: CacheDatabase, purged: number) =>
  tablesWithAccount(db).flatMap((table) => {
    const n = Number(
      db.prepare(`SELECT count(*) AS n FROM ${JSON.stringify(table)} WHERE account_id = ?`).get(purged)?.n,
    )
    return n ? [`${table}: ${n}`] : []
  })

const orphanVectors = (db: CacheDatabase) =>
  Number(
    db
      .prepare(
        "SELECT count(*) AS n FROM embeddings v WHERE NOT EXISTS (SELECT 1 FROM chunks k WHERE k.content_hash = v.content_hash)",
      )
      .get()?.n,
  )

const mailOf = async (store: MessageStore, key: AccountKey, text: string) => {
  const accountId = await store.accounts.saveAccount(key, { name: null })
  await store.mail.saveThread({
    accountId,
    externalId: "thread-1",
    now: 1000,
    emails: [
      {
        externalId: `<${key.account}>`,
        subject: "Quarterly planning",
        from: { address: "carol@example.com", name: "Carol Example" },
        to: [{ address: key.account, name: null }],
        sentAt: 1000,
        receivedAt: 1000,
        bodyText: text,
        mailboxes: [{ externalId: "INBOX", name: "Inbox", kind: "inbox" }],
        attachments: [
          {
            position: 0,
            kind: "file",
            mime: "text/plain",
            name: "notes.txt",
            title: null,
            url: null,
            size: 10,
            width: null,
            height: null,
            duration: null,
            providerRef: { part: 2 },
            localPath: null,
            text: `${text} attached`,
            normalizedText: null,
            extraction: "text",
            extractor: "plain",
            extractionError: null,
            contentSha256: null,
            extractedAt: 1000,
          },
        ],
      },
    ],
  })
  await store.tags.addTags(key, { type: "chat", chatId: "thread-1" }, ["planning"])
  await store.tags.addTags(key, { type: "message", chatId: "thread-1", messageId: `<${key.account}>` }, ["urgent"])
  return accountId
}

const seeded = async () => {
  const path = join(mkdtempSync(join(tmpdir(), "purge-isolation-")), "store.db")
  const store = await openStore({ path })
  opened.push(store)
  const db = await openCache(path)
  opened.push(db)
  const mailA = await mailOf(store, MAIL_A, "Roadmap for Alice")
  await mailOf(store, MAIL_B, "Roadmap for Bob")
  const pieces = await store.mail.chunksToEmbed(MODEL, { limit: 50 })
  await store.vectors.saveVectors(
    MODEL,
    2,
    pieces.map(({ hash }, index) => ({ hash, vector: new Float32Array([index, 1]) })),
  )
  await store.chats.saveChats(TG, [
    { id: "5", title: "Team", kind: "group", unreadCount: 0, lastMessageAt: null, participantsCount: null },
  ])
  await store.messages.saveMessages(
    TG,
    "5",
    [
      {
        id: "1",
        chatId: "5",
        senderId: "9",
        senderName: "Carol Example",
        timestamp: new Date(2000).toISOString(),
        editedAt: null,
        text: "the roadmap call",
        outgoing: false,
        attachments: [],
        replyTo: null,
        forwardedFrom: null,
        reactions: null,
      },
    ],
    { via: "history" },
  )
  const meetings: number[] = []
  for (const key of [MEET_A, MEET_B]) {
    const accountId = await store.accounts.saveAccount(key, { name: null })
    const input = sampleMeeting()
    input.meeting.accountId = accountId
    await store.meetings.saveMeeting(input)
    meetings.push(accountId)
  }
  return { store, db, mailA, meetA: meetings[0] as number }
}

describe("purging one account", () => {
  it("removes a mail account whole and leaves every other account as it was", async () => {
    const { store, db, mailA } = await seeded()
    const before = others(db, mailA)
    await store.accounts.purge(MAIL_A)
    expect(leftovers(db, mailA)).toEqual([])
    expect(others(db, mailA)).toEqual(before)
    expect(orphanPointers(db).filter(({ count }) => count > 0)).toEqual([])
    expect(orphanVectors(db)).toBe(0)
    expect((await store.mail.emails({})).map(({ externalId }) => externalId)).toEqual(["<bob@example.com>"])
    expect((await store.tags.tags(MAIL_B)).map(({ tag }) => tag).sort()).toEqual(["planning", "urgent"])
    expect(await store.people.people("email", {})).toEqual(expect.objectContaining({ get: expect.any(Function) }))
    expect((await store.people.people("email", {})).get("carol@example.com")).toBeDefined()
  })

  it("removes a meeting account whole and leaves the other meeting account as it was", async () => {
    const { store, db, meetA } = await seeded()
    const before = others(db, meetA)
    await store.accounts.purge(MEET_A)
    expect(leftovers(db, meetA)).toEqual([])
    expect(others(db, meetA)).toEqual(before)
    expect(orphanPointers(db).filter(({ count }) => count > 0)).toEqual([])
    expect(orphanVectors(db)).toBe(0)
  })

  it("removes a messenger account whole and leaves the mail and meeting accounts as they were", async () => {
    const { store, db } = await seeded()
    const tg = Number(db.prepare("SELECT id FROM accounts WHERE provider = 'tg'").get()?.id)
    const before = others(db, tg)
    await store.accounts.purge(TG)
    expect(leftovers(db, tg)).toEqual([])
    expect(others(db, tg)).toEqual(before)
    expect(orphanPointers(db).filter(({ count }) => count > 0)).toEqual([])
    expect(orphanVectors(db)).toBe(0)
  })

  it("removes a calendar account with its calendars, mail rules, reminders and proposals", async () => {
    const { store, db } = await seeded()
    const key: AccountKey = { provider: "google-calendar", account: "owner-1" }
    const account = await store.accounts.saveAccount(key, { name: null })
    const run = (sql: string, ...params: number[]) => db.prepare(sql).run(...params)
    run(
      `INSERT INTO mail_rules (account_id, conditions, actions, source, decided_at, created_at, updated_at)
       VALUES (?, '{}', '[]', 'owner', 1, 1, 1)`,
      account,
    )
    run(`INSERT INTO projects (key, name, type, created_at, updated_at) VALUES ('PURGE', 'Purge', 'work', 1, 1)`)
    run(`INSERT INTO tasks (project_id, number, key, title, type, status, author_type, author_id, source, created_at,
           updated_at) VALUES (last_insert_rowid(), 1, 'PURGE-1', 'Call back', 'promise', 'open', 'person', 1, 'owner', 1, 1)`)
    run(
      `INSERT INTO reminders (task_id, account_id, due_at, timezone, state, created_at, updated_at)
       VALUES (last_insert_rowid(), ?, 5, 'UTC', 'pending', 1, 1)`,
      account,
    )
    run(
      `INSERT INTO proposed_actions (kind, account_id, status, proposed_by_type, proposed_by_id, created_at, updated_at)
       VALUES ('send', ?, 'pending', 'agent', 1, 1, 1)`,
      account,
    )
    const [calendar] = await store.calendar.saveCalendars(
      account,
      [
        {
          externalId: "primary",
          title: "Work",
          timezone: "UTC",
          accessRole: "owner",
          primary: true,
          syncByDefault: true,
        },
      ],
      1,
    )
    await store.calendar.saveEntries(
      calendar?.id as number,
      [{ externalId: "e1", kind: "single", status: "confirmed", title: "Review", startsAt: 5000, endsAt: 9000 }],
      1,
    )
    const before = others(db, account)
    await store.accounts.purge(key)
    expect(leftovers(db, account)).toEqual([])
    expect(others(db, account)).toEqual(before)
    expect(db.prepare("SELECT count(*) AS n FROM calendar_entries").get()).toEqual({ n: 0 })
    expect(db.prepare("SELECT count(*) AS n FROM tasks").get()).toEqual({ n: 1 })
    expect(orphanPointers(db).filter(({ count }) => count > 0)).toEqual([])
  })

  it("removes the people only that account had seen, and keeps the tagged and the shared ones", async () => {
    const { store, db } = await seeded()
    await store.accounts.saveAccount(TG_2, { name: null })
    await store.people.savePeople(TG, [
      { id: "21", name: "Dave Example" },
      { id: "22", name: "Erin Example" },
      { id: "23", name: "Carol Example" },
    ])
    await store.people.savePeople(TG_2, [{ id: "22", name: "Erin Example" }])
    const dave = await store.people.personOf({ provider: "tg", id: "21" })
    await store.knowledge.addTags(null, { type: "person", id: dave?.uid as string }, ["client"])
    await store.people.linkIdentities(
      { provider: "tg", id: "23" },
      { provider: "email", id: "carol@example.com" },
      { method: "manual", by: "owner" },
    )
    const carol = await store.people.personOf({ provider: "tg", id: "9" })
    expect(carol).toBeDefined()
    const persons = Number(db.prepare("SELECT count(*) AS n FROM persons").get()?.n)

    await store.accounts.purge(TG)

    const tgIds = db
      .prepare("SELECT external_id AS id FROM identities WHERE provider = 'tg' ORDER BY external_id")
      .all()
      .map(({ id }) => String(id))
    expect(tgIds).toEqual(["21", "22", "23"])
    expect(await store.people.personOf({ provider: "tg", id: "9" })).toBeUndefined()
    expect(Number(db.prepare("SELECT count(*) AS n FROM persons").get()?.n)).toBe(persons - 1)
    expect((await store.people.people("email", {})).get("carol@example.com")).toBeDefined()
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([])
    expect(orphanPointers(db).filter(({ count }) => count > 0)).toEqual([])
  })

  it("undoes the merges its wrong names caused, so the account imported again with right names joins no one", async () => {
    const { store, db } = await seeded()
    // The export gave Dan the name of the mail contact Carol, and Sam's two ids one name.
    await store.people.savePeople(TG, [
      { id: "31", name: "Carol Example" },
      { id: "41", name: "Sam Example" },
      { id: "42", name: "Sam Example" },
      { id: "51", name: "Erin Example", email: "carol@example.com" },
    ])
    await store.people.scanMatches({ full: true })
    expect((await store.people.personOf({ provider: "tg", id: "51" }))?.identities).toContainEqual(
      expect.objectContaining({ id: "51", method: "same-email", linkedBy: "tg" }),
    )
    const uidOf = async (provider: string, id: string) => (await store.people.personOf({ provider, id }))?.uid
    const carol = await uidOf("email", "carol@example.com")
    expect(await uidOf("tg", "31")).toBe(carol)
    const sam = await uidOf("tg", "41")
    expect(await uidOf("tg", "42")).toBe(sam)
    db.prepare(
      "INSERT INTO chunks (chunkable_type, chunkable_id, position, start_offset, end_offset, content_hash, " +
        "created_at, updated_at) VALUES ('person', ?, 0, 0, 11, 'sam-card', 1, 1)",
    ).run(Number(sam))

    await store.accounts.purge(TG)

    expect(db.prepare("SELECT count(*) AS n FROM identities WHERE provider = 'tg'").get()).toEqual({ n: 0 })
    expect(await store.people.personByUid(sam as string)).toBeUndefined()
    expect(db.prepare("SELECT count(*) AS n FROM chunks WHERE chunkable_type = 'person'").get()).toEqual({ n: 0 })
    expect(await uidOf("email", "carol@example.com")).toBe(carol)
    expect(orphanPointers(db).filter(({ count }) => count > 0)).toEqual([])

    await store.people.savePeople(TG, [
      { id: "31", name: "Dan Example" },
      { id: "41", name: "Sam Example" },
      { id: "42", name: "Sam Other" },
    ])
    await store.people.scanMatches()

    expect(await uidOf("tg", "31")).not.toBe(carol)
    expect(await uidOf("tg", "42")).not.toBe(await uidOf("tg", "41"))
  })

  it("keeps the one identity of a person something points at, however it was linked", async () => {
    const { store, db } = await seeded()
    await store.people.savePeople(TG, [{ id: "61", name: "Kim Example" }])
    const kim = (await store.people.personOf({ provider: "tg", id: "61" }))?.uid as string
    await store.knowledge.addTags(null, { type: "person", id: kim }, ["client"])
    // A person a sender bot or a record import made links its identity by `bot` or `import`, not `initial`.
    db.prepare(
      "UPDATE identity_links SET method = 'import', author = 'import' WHERE identity_id = " +
        "(SELECT id FROM identities WHERE provider = 'tg' AND external_id = '61')",
    ).run()

    await store.accounts.purge(TG)

    expect((await store.people.personOf({ provider: "tg", id: "61" }))?.uid).toBe(kim)
  })

  it("removes a CRM account's deals, leads and pipelines and leaves another portal's as they were", async () => {
    const { store, db } = await seeded()
    const crm = async (key: AccountKey) => {
      const stages = (prefix: string) => [
        { externalId: `${prefix}1`, name: "New", position: 10, outcome: "open" as const },
        { externalId: `${prefix}2`, name: "Won", position: 20, outcome: "won" as const },
      ]
      await store.crm.savePipelines(key, "deal", [{ externalId: "p1", name: "Sales", stages: stages("s") }])
      await store.crm.savePipelines(key, "lead", [{ externalId: "l", name: "Leads", stages: stages("n") }])
      await store.crm.saveOrganizations(key, [{ externalId: "c1", name: `${key.account} LLC` }])
      await store.crm.savePeople(key, [{ externalId: "5", name: "Ana Example", email: "ana@example.com" }])
      await store.crm.saveItems(key, "deal", [
        {
          externalId: "d1",
          title: "Website",
          pipeline: "p1",
          stage: "s1",
          organization: "c1",
          people: [{ externalId: "5", role: "contact" }],
        },
      ])
      await store.crm.saveItems(key, "lead", [{ externalId: "e1", title: "Inbound", pipeline: "l", stage: "n1" }])
    }
    await crm(PORTAL_A)
    await crm(PORTAL_B)
    const portal = Number(db.prepare("SELECT id FROM accounts WHERE external_id = 'portal-a'").get()?.id)
    const ofItsDeals = Number(
      db
        .prepare(
          "SELECT count(*) AS n FROM involvements WHERE account_id IS NULL AND subject_type = 'deal' " +
            "AND subject_id IN (SELECT id FROM deals WHERE account_id = ?)",
        )
        .get(portal)?.n,
    )
    expect(ofItsDeals).toBeGreaterThan(0)
    const before = others(db, portal)
    await store.accounts.purge(PORTAL_A)
    expect(leftovers(db, portal)).toEqual([])
    expect(others(db, portal)).toEqual({ ...before, involvements: Number(before.involvements) - ofItsDeals })
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([])
    expect(orphanPointers(db).filter(({ count }) => count > 0)).toEqual([])
    expect((await store.deals.list({ account: PORTAL_B })).items.map(({ externalId }) => externalId)).toEqual(["d1"])
  })
})
