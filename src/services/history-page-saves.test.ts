import { mkdtempSync, readdirSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import type { Messenger } from "../cli/messenger/context.js"
import { stored } from "../cli/messenger/stored.js"
import type { Message } from "../domain/models.js"
import type { MessengerAdapter } from "../ports/messenger.js"
import type { SendGuard } from "../sends/guard.js"
import { historyStartKey, type MessageStore, openSqlite, openStore } from "../store/store.js"
import { archiveService } from "./archive.js"
import { gapsService } from "./archive-gaps.js"
import { storedDeps } from "./deps.js"

const account = { provider: "test", account: "500" }
const messageAt = (id: number): Message => ({
  id: String(id),
  chatId: "7",
  senderId: "9",
  senderName: "Olga",
  timestamp: new Date(Date.parse("2026-09-27T10:00:00.000Z") + id * 60_000).toISOString(),
  editedAt: null,
  text: `chapter ${id}`,
  outgoing: false,
  attachments: [],
  replyTo: null,
  forwardedFrom: null,
  reactions: null,
})
const HISTORY = Array.from({ length: 9 }, (_, index) => messageAt(index + 1))

const opened: MessageStore[] = []
afterEach(async () => {
  for (const store of opened.splice(0)) await store.close()
})

const setUp = async (page: { partial?: true } = {}) => {
  const path = join(mkdtempSync(join(tmpdir(), "page-saves-")), "m.db")
  const store = await openStore({ path })
  opened.push(store)
  await store.chats.saveChats(account, [
    { id: "7", title: "Book club", kind: "group", unreadCount: 0, lastMessageAt: null, participantsCount: 4 },
  ])
  const asked: unknown[] = []
  const warnings: string[] = []
  const adapter = {
    self: () => "500",
    history: async (_chat: string, window: { limit: number; before?: string }) => {
      asked.push(window)
      const older = HISTORY.filter((one) => window.before === undefined || Number(one.id) < Number(window.before))
      const items = older.slice(-window.limit)
      return { items, hasMore: older.length > items.length, ...page }
    },
  } as unknown as MessengerAdapter
  const connection = stored(adapter, {
    account,
    store: async () => store,
    warn: (text) => warnings.push(text),
    events: () => {},
    profile: { app: "chat", name: "work" },
  })
  const messenger = {
    provider: "test",
    app: { command: "chat" },
    chatArgument: "a chat",
    fetching: { page: 3, maxPageSize: 3, maxPages: 10, pause: "1ms", orderBy: "id" },
  } as Messenger
  const guard = { check: () => {}, record: () => {} } as unknown as SendGuard
  const deps = {
    ...storedDeps(messenger, store, account, guard),
    offline: false,
    connection: async () => connection,
  }
  /** A write another process or a full disk refuses, once for this store: the trigger lives in the file. */
  const refuse = async (when: string) => {
    const { database } = await openSqlite(path)
    try {
      database.exec(`CREATE TRIGGER refused BEFORE INSERT ON ${when} BEGIN SELECT RAISE(ABORT, 'refused'); END`)
    } finally {
      database.close()
    }
  }
  const allow = async () => {
    const { database } = await openSqlite(path)
    try {
      database.exec("DROP TRIGGER refused")
    } finally {
      database.close()
    }
  }
  return {
    store,
    deps,
    asked,
    warnings,
    refuse,
    allow,
    sync: () =>
      archiveService(deps).fetch("7", {
        limit: 100,
        pageSize: 3,
        pauseMs: 0,
        note: () => {},
        stop: new AbortController().signal,
        onPage: () => {},
      }),
    ids: async () => (await store.messages.messages(account, "7", { limit: 100 })).items.map((one) => Number(one.id)),
    ranges: () => store.sync.ranges(account, "7"),
  }
}

describe("a page of history and its held stretch", () => {
  it("**a page that was not saved is not held**, and the next sync fetches it", async () => {
    const { store, refuse, allow, sync, ids, ranges } = await setUp()
    await refuse("messages WHEN new.external_id = '5'")

    await expect(sync()).rejects.toThrow()

    expect(await ids()).toEqual([7, 8, 9])
    expect(await ranges()).toEqual([{ from: 7, to: 9 }])
    expect(await store.sync.syncState(account, historyStartKey("7"))).toBeUndefined()

    await allow()
    expect(await sync()).toMatchObject({ complete: true, ranges: [{ from: 1, to: 9 }] })
    expect(await ids()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
  })

  it("a stretch that was not marked leaves no messages of its page", async () => {
    const { refuse, sync, ids, ranges } = await setUp()
    await refuse("sync_ranges")

    await expect(sync()).rejects.toThrow()

    expect(await ids()).toEqual([])
    expect(await ranges()).toEqual([])
  })

  it("`--all` counts the chat as failed", async () => {
    const { deps, refuse } = await setUp()
    await refuse("messages WHEN new.external_id = '5'")
    const connection = await deps.connection()
    const listing = {
      self: () => "500",
      history: connection.history,
      chats: async () => ({
        items: [{ id: "7", title: "Book club", kind: "group", unreadCount: 0, lastMessageAt: messageAt(9).timestamp }],
        hasMore: false,
      }),
    } as unknown as MessengerAdapter

    const answer = await archiveService({ ...deps, connection: async () => listing }).fetchAll({
      limit: 100,
      pageSize: 3,
      pauseMs: 0,
      note: () => {},
      stop: new AbortController().signal,
      onPage: () => {},
    })

    expect(answer).toMatchObject({ complete: false, items: [{ chat: "7", complete: false }], batch: { failed: 1 } })
  })

  it("**a gap whose page was not saved stays open**", async () => {
    const { store, deps, refuse, ids, ranges } = await setUp()
    const held = (list: number[]) => list.map((id) => messageAt(id))
    await store.messages.saveMessages(account, "7", held([1, 2, 3, 7, 8, 9]), { via: "history" })
    await store.sync.markRange(account, "7", 1, 3)
    await store.sync.markRange(account, "7", 7, 9)
    await refuse("messages WHEN new.external_id = '5'")

    expect(await gapsService(deps).repair("7", { pauseMs: 0 })).toMatchObject({
      complete: false,
      repaired: [],
      stopped: "fetch_failed",
      after: { gaps: [{ from: 4, to: 6 }] },
    })
    expect(await ids()).toEqual([1, 2, 3, 7, 8, 9])
    expect(await ranges()).toHaveLength(2)
  })

  it("a page the messenger could only read in part is saved, and nothing is held", async () => {
    const { sync, ids, ranges } = await setUp({ partial: true })

    expect(await sync()).toMatchObject({ complete: false })

    expect(await ids()).toEqual([7, 8, 9])
    expect(await ranges()).toEqual([])
  })

  it("the sync still records the profile's account, and asks the adapter for nothing new", async () => {
    const { store, sync, asked, warnings } = await setUp()

    await sync()

    expect(await store.accounts.profiles()).toEqual({ chat: { work: account } })
    expect(asked[0]).toEqual({ limit: 3, reactions: false })
    expect(warnings).toEqual([])
  })
})

it("**no code marks a stretch apart from its messages**: only the store and a test fixture call markRange", () => {
  const src = fileURLToPath(new URL("..", import.meta.url))
  const callers = readdirSync(src, { recursive: true, encoding: "utf8" })
    .map((name) => name.replaceAll("\\", "/"))
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .filter((name) => /\.markRange\(/.test(readFileSync(join(src, name), "utf8")))
  expect(callers.sort()).toEqual(["store/messages.ts", "store/sync.ts", "testing/project-status.ts"])
})
