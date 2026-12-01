import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it } from "vitest"
import type { Message } from "../domain/models.js"
import { ISSUE_OF_KEY, TEAM_KEYS } from "./sqlite/mention-drain.js"
import { type AccountKey, type MessageStore, openStore } from "./store.js"

const WORK_TRACKER: AccountKey = { provider: "linear", account: "work" }
const OTHER_TRACKER: AccountKey = { provider: "linear", account: "other" }
const WORK_CHAT: AccountKey = { provider: "telegram", account: "1" }
const HOME_CHAT: AccountKey = { provider: "telegram", account: "2" }
const NOW = Date.parse("2026-12-01T12:00:00Z")

const opened: { close(): unknown }[] = []
afterEach(async () => {
  for (const one of opened.splice(0)) await one.close()
})

const message = (id: string, text: string): Message => ({
  ...{ id, chatId: "-1", senderId: "7", senderName: "Ana", timestamp: new Date(NOW).toISOString() },
  ...{ editedAt: null, text, outgoing: false, attachments: [], replyTo: null, forwardedFrom: null, reactions: null },
})

const fresh = async () => {
  const path = join(mkdtempSync(join(tmpdir(), "tracker-key-")), "store.db")
  const store = await openStore({ path, now: () => NOW })
  opened.push(store)
  return { path, store }
}

const team = (store: MessageStore, account: AccountKey, key = "ENG") =>
  store.tracker.save(account, "team", [{ externalId: `team-${key}`, name: "Engineering", key }], NOW)

const issue = (store: MessageStore, account: AccountKey, key: string, description?: string) =>
  store.tracker.save(
    account,
    "issue",
    [{ externalId: `issue-${key}`, title: "Synthetic issue", key, team: "team-ENG", description }],
    NOW,
  )

const write = (store: MessageStore, account: AccountKey, id: string, text: string) =>
  store.messages.saveMessages(account, "-1", [message(id, text)], { via: "history" })

/** Every stored mention, as `<source type> <kind> <value> <status> <target>`. */
const rows = (path: string, kind?: string) => {
  const database = new DatabaseSync(path, { readOnly: true })
  try {
    return database
      .prepare(
        "SELECT mn.source_type, mn.kind, mn.value, mn.status, mn.target_type, t.external_id FROM mentions mn " +
          "LEFT JOIN tracker_items t ON mn.target_type = 'tracker_item' AND t.id = mn.target_id " +
          "WHERE ? IS NULL OR mn.kind = ? ORDER BY mn.source_type, mn.source_id, mn.start_offset",
      )
      .all(kind ?? null, kind ?? null)
      .map((row) => [row.source_type, row.kind, row.value, row.status, row.external_id ?? "-"].map(String).join(" "))
  } finally {
    database.close()
  }
}

describe("tracker-key mentions", () => {
  it("writes a key only for a team a tracker account of the text's scope holds, and links its one issue", async () => {
    const { path, store } = await fresh()
    await store.accounts.saveAccount(WORK_TRACKER, { name: null, scope: "work" })
    await store.accounts.saveAccount(WORK_CHAT, { name: null, scope: "work" })
    await team(store, WORK_TRACKER)
    await issue(store, WORK_TRACKER, "ENG-12")
    await write(
      store,
      WORK_CHAT,
      "1",
      "ENG-12 breaks on UTF-8 and ISO-8601; eng-99 is next, see v2.ENG-12 and ENG-12.1",
    )
    await write(store, HOME_CHAT, "2", "ENG-12 at home")

    expect(rows(path, "tracker-key")).toEqual([
      "message tracker-key eng-12 linked issue-ENG-12",
      "message tracker-key eng-99 found -",
    ])
  })

  it("links a key to neither issue when two accounts of the scope hold one with it", async () => {
    const { path, store } = await fresh()
    for (const account of [WORK_TRACKER, OTHER_TRACKER]) {
      await team(store, account)
      await issue(store, account, "ENG-12")
    }
    await write(store, WORK_CHAT, "1", "about ENG-12")

    expect(rows(path, "tracker-key")).toEqual(["message tracker-key eng-12 found -"])
  })

  it("unlinks a key a second account's issue makes ambiguous, and links it again when that issue is deleted", async () => {
    const { path, store } = await fresh()
    await team(store, WORK_TRACKER)
    await issue(store, WORK_TRACKER, "ENG-12")
    await write(store, WORK_CHAT, "1", "about ENG-12")
    expect(rows(path, "tracker-key")).toEqual(["message tracker-key eng-12 linked issue-ENG-12"])

    await team(store, OTHER_TRACKER)
    await issue(store, OTHER_TRACKER, "ENG-12")
    expect(rows(path, "tracker-key")).toEqual(["message tracker-key eng-12 found -"])

    await store.tracker.save(
      OTHER_TRACKER,
      "issue",
      [{ externalId: "issue-ENG-12", title: "Synthetic issue", deleted: true }],
      NOW + 1,
    )
    expect(rows(path, "tracker-key")).toEqual(["message tracker-key eng-12 linked issue-ENG-12"])
  })

  it("links a key written before its issue was synced, and reads texts again once for a team synced after them", async () => {
    const { path, store } = await fresh()
    await team(store, WORK_TRACKER)
    await write(store, WORK_CHAT, "1", "ENG-12 first")
    await write(store, WORK_CHAT, "2", "OPS-3 before its team")
    expect(rows(path, "tracker-key")).toEqual(["message tracker-key eng-12 found -"])

    await issue(store, WORK_TRACKER, "ENG-12")
    await team(store, WORK_TRACKER, "OPS")
    expect(rows(path, "tracker-key")).toEqual(["message tracker-key eng-12 linked issue-ENG-12"])

    expect(await store.mentions.readNewTrackerKeys()).toMatchObject({ messages: 2 })
    expect(rows(path, "tracker-key")).toEqual([
      "message tracker-key eng-12 linked issue-ENG-12",
      "message tracker-key ops-3 found -",
    ])
    expect(await store.mentions.readNewTrackerKeys()).toBeUndefined()
  })

  it("reads a tracker's issues and comments for keys and links only, never phones, addresses or names", async () => {
    const { path, store } = await fresh()
    await team(store, WORK_TRACKER)
    await issue(store, WORK_TRACKER, "ENG-1")
    await issue(
      store,
      WORK_TRACKER,
      "ENG-2",
      "Blocked by ENG-1, call +34 600 000 001 or ana@example.com, https://example.org/x",
    )
    await store.tracker.save(
      WORK_TRACKER,
      "comment",
      [{ externalId: "c-1", issue: "issue-ENG-2", body: "dup of ENG-1" }],
      NOW,
    )

    expect(rows(path)).toEqual([
      "tracker_item tracker-key eng-1 linked issue-ENG-1",
      "tracker_item url https://example.org/x found -",
      "tracker_item tracker-key eng-1 linked issue-ENG-1",
    ])
  })

  it("drops the account's tracker mentions with it, and unlinks the keys that named its issues", async () => {
    const { path, store } = await fresh()
    await team(store, WORK_TRACKER)
    await issue(store, WORK_TRACKER, "ENG-1")
    await issue(store, WORK_TRACKER, "ENG-2", "after ENG-1")
    await write(store, WORK_CHAT, "1", "ENG-1 done")

    await store.accounts.purge(WORK_TRACKER)

    expect(rows(path)).toEqual(["message tracker-key eng-1 found -"])
  })

  it("finds a key's issue and the team keys from indexes, never a scan of tracker items", async () => {
    const { path, store } = await fresh()
    await team(store, WORK_TRACKER)
    const database = new DatabaseSync(path, { readOnly: true })
    try {
      const plan = (sql: string, ...params: (string | number)[]) =>
        database
          .prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .all(...params)
          .map((row) => String(row.detail))
      expect(plan(ISSUE_OF_KEY, 1, "ENG-1")).toEqual([
        "SEARCH tracker_items USING INDEX tracker_items_by_account_id_key_folded (account_id=? AND key_folded=?)",
      ])
      expect(plan(TEAM_KEYS, 1).join("\n")).toContain(
        "USING INDEX tracker_items_by_account_id_kind_parent_id (account_id=? AND kind=?)",
      )
    } finally {
      database.close()
    }
  })
})
