import { createHash } from "node:crypto"
import { copyFileSync, mkdtempSync, readdirSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { searchAll } from "../services/search-all.js"
import { rollBackTo } from "../testing/older-store.js"
import type { CacheDatabase, SqlValue } from "./driver.js"
import { migrate } from "./migrations.js"
import { openCache } from "./open.js"
import { scoped } from "./sqlite/candidate-cut.js"
import { MAIL, MESSAGES } from "./sqlite/lucene-fields.js"
import { shownReasons } from "./sqlite/person-ties.js"
import { type AccountKey, openStore } from "./store.js"

const TG: AccountKey = { provider: "telegram", account: "1" }
const NOW = Date.parse("2026-11-30T12:00:00Z")

const handles: { close(): unknown }[] = []
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close()
})

const message = (id: string, senderId: string | null, outgoing: boolean, text = "synthetic", second = 0) => ({
  ...{ id, chatId: "30", senderId, senderName: null, editedAt: null, outgoing },
  ...{ timestamp: new Date(NOW + second * 1000).toISOString(), text, attachments: [], replyTo: null },
  ...{ forwardedFrom: null, reactions: null },
})

const versionEightyOne = async () => {
  const path = join(mkdtempSync(join(tmpdir(), "version-82-")), "store.db")
  const store = await openStore({ path })
  await store.people.savePeople(TG, [
    { id: "1", name: "Me" },
    { id: "20", name: "Ana Group" },
  ])
  await store.people.linkToOwner({ provider: "telegram", id: "1" })
  await store.chats.saveChats(TG, [
    { id: "30", title: "Big group", kind: "group", unreadCount: 0, lastMessageAt: null, participantsCount: 40 },
  ])
  await store.messages.saveMessages(TG, "30", [message("a", "20", false), message("b", "20", false)], {
    via: "history",
  })
  await store.close()
  const old = await openCache(path)
  rollBackTo(old, 82)
  old.close()
  return path
}

/** Every statement `work` prepares, with the parameters it ran with. */
const recorded = (database: CacheDatabase, work: (database: CacheDatabase) => unknown) => {
  const statements: { sql: string; params: SqlValue[] }[] = []
  work({
    ...database,
    exec: (sql) => database.exec(sql),
    prepare: (sql) => {
      const statement = database.prepare(sql)
      return {
        ...statement,
        run: (...params) => statement.run(...params),
        get: (...params) => statement.get(...params),
        all: (...params) => {
          statements.push({ sql, params })
          return statement.all(...params)
        },
      }
    },
  })
  return statements
}

it("answers the chat ties of a version 81 store's senders from the indexes, without reading their messages", async () => {
  const path = await versionEightyOne()
  const store = await openStore({ path })
  handles.push(store)
  const ana = (await store.people.list({ query: "Ana", kind: "all", limit: 5 })).items[0]
  expect(ana?.name).toBe("Ana Group")
  const database = await openCache(path)
  handles.push(database)

  const indexes = database
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'messages' AND name LIKE 'messages_by_sender%'",
    )
    .all()
    .map(({ name }) => String(name))
  expect(indexes).toEqual(["messages_by_sender_identity_id_outgoing_chat_id"])

  const person = Number(ana?.person.replace(/^person:/, ""))
  const ties = recorded(database, (recording) => shownReasons(recording, [person])).find(({ sql }) =>
    sql.includes("'chat' AS tie"),
  )
  const plan = database
    .prepare(`EXPLAIN QUERY PLAN ${ties?.sql}`)
    .all(...(ties?.params ?? []))
    .map((row) => String(row.detail))
  const messages = plan.filter((line) => /^SEARCH [soi] USING/.test(line))
  expect(messages.length, plan.join("\n")).toBeGreaterThan(0)
  expect(
    messages.every((line) => line.includes("USING COVERING INDEX")),
    plan.join("\n"),
  ).toBe(true)
})

it("orders a version 81 store's messages and mail by time from an index", async () => {
  const database = await openCache(await versionEightyOne())
  handles.push(database)
  migrate(database)
  const planOf = (sql: string) =>
    database
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all()
      .map((row) => String(row.detail))
  expect(planOf("SELECT id FROM messages ORDER BY sent_at DESC LIMIT 5")).toEqual([
    "SCAN messages USING COVERING INDEX messages_by_sent_at",
  ])
  expect(planOf("SELECT id FROM emails ORDER BY coalesce(sent_at, received_at) DESC LIMIT 5")).toEqual([
    "SCAN emails USING COVERING INDEX emails_by_sent_or_received",
  ])
})

it("reads a scope from an index for a version 81 store's message and mail candidates, never their rows", async () => {
  const database = await openCache(await versionEightyOne())
  handles.push(database)
  migrate(database)
  for (const [corpus, read] of [
    [MESSAGES, "SEARCH m USING COVERING INDEX messages_by_id_scope (id=?)"],
    [MAIL, "SEARCH emails USING COVERING INDEX emails_by_id_scope (id=?)"],
  ] as const) {
    const statement = scoped(
      database,
      corpus,
      `WITH d(id) AS MATERIALIZED (SELECT 1) SELECT m.id FROM d CROSS JOIN ${corpus.rows} m JOIN accounts ac ON ` +
        "ac.id=m.account_id WHERE m.id=d.id AND m.deleted_at IS NULL AND ac.provider='telegram'",
    )
    const plan = database
      .prepare(`EXPLAIN QUERY PLAN ${statement}`)
      .all()
      .map((row) => String(row.detail))
    expect(plan.filter((line) => / m\b|emails/.test(line))).toEqual([read])
  }
  expect(scoped(database, MESSAGES, "SELECT m.text FROM d CROSS JOIN messages m WHERE m.id=d.id")).toBeUndefined()
})

it("searches a version 81 store read-only as it is: no migration, no write, the same hits", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "version-82-")), "store.db")
  const store = await openStore({ path })
  await store.people.savePeople(TG, [
    { id: "1", name: "Me" },
    { id: "20", name: "Ana Group" },
  ])
  await store.chats.saveChats(TG, [
    { id: "30", title: "Big group", kind: "group", unreadCount: 0, lastMessageAt: null, participantsCount: 40 },
  ])
  // A word start with more candidates than a page, three to a second, so the page comes from a cut of them.
  const words = ["anagram", "anatomy", "analysis"]
  await store.messages.saveMessages(
    TG,
    "30",
    Array.from({ length: 90 }, (_, n) =>
      message(String(100 + n), "20", false, `${words[n % 3]}${" y".repeat(n % 4)}`, Math.floor(n / 3)),
    ),
    { via: "history" },
  )
  await store.searchIndex.upkeep()
  await store.close()
  const older = join(dirname(path), "older.db")
  copyFileSync(path, older)
  const rolled = await openCache(older)
  rollBackTo(rolled, 82)
  rolled.close()

  const search = async (file: string) => {
    const opened = await openStore({ path: file, readOnly: true })
    try {
      const found = await searchAll(opened, TG, { text: "ana", limit: 20, only: ["messages", "people"] })
      return { items: found.items, hasMore: found.hasMore, skipped: found.skipped }
    } finally {
      await opened.close()
    }
  }
  // SQLite's shared-memory file is no data; the store and its write-ahead log are.
  const files = () =>
    Object.fromEntries(
      readdirSync(dirname(older))
        .filter((name) => name.startsWith("older.db") && !name.endsWith("-shm"))
        .map((name) => ({ name, bytes: readFileSync(join(dirname(older), name)) }))
        .filter(({ name, bytes }) => !(name.endsWith("-wal") && bytes.length === 0))
        .map(({ name, bytes }) => [name, createHash("sha256").update(bytes).digest("hex")]),
    )
  const before = files()
  const asIs = await search(older)
  expect(files()).toEqual(before)
  const current = await search(path)
  expect(current.items).toHaveLength(20)
  expect(current.hasMore).toBe(true)
  expect(current.items.some(({ kind }) => kind === "person")).toBe(true)
  expect(asIs).toEqual(current)

  const check = await openCache(older)
  handles.push(check)
  expect(check.prepare("SELECT max(version) AS version FROM schema_migrations").get()).toEqual({ version: 81 })
  expect(check.prepare("SELECT 1 FROM sqlite_master WHERE name = 'messages_by_id_scope'").get()).toBeUndefined()
  // The next writable open builds what the read-only one went without.
  const writable = await openStore({ path: older })
  await writable.close()
  expect(check.prepare("SELECT max(version) AS version FROM schema_migrations").get()).toEqual({ version: 82 })
})
