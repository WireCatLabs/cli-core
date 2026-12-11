import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CliError } from "@wirecat/cli-base"
import { afterEach, describe, expect, it } from "vitest"
import type { Messenger } from "../cli/messenger/context.js"
import type { Chat, Message } from "../domain/models.js"
import type { MessengerAdapter } from "../ports/messenger.js"
import type { SendGuard } from "../sends/guard.js"
import { fetchedKey, historyStartKey, type MessageStore, openStore } from "../store/store.js"
import { archiveService } from "./archive.js"
import type { ServiceDeps } from "./deps.js"
import { storedDeps } from "./deps.js"
import { inboxService } from "./inbox.js"
import { servicesFor } from "./index.js"

const account = { provider: "test", account: "500" }
const messenger = { provider: "test", chatArgument: "a chat" } as Messenger
const guard = {} as SendGuard

const chat: Chat = {
  id: "7",
  title: "Book club",
  kind: "group",
  unreadCount: 0,
  lastMessageAt: "2026-09-27T10:05:00.000Z",
  participantsCount: 4,
}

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

const opened: MessageStore[] = []
const emptyStore = async () => {
  const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "services-")), "m.db") })
  opened.push(store)
  await store.chats.saveChats(account, [chat])
  return store
}

afterEach(async () => {
  for (const store of opened.splice(0)) await store.close()
})

describe("the archive service", () => {
  it("fetches a chat page by page into the store, then reads it back out oldest first", async () => {
    const store = await emptyStore()
    const history = [1, 2, 3, 4, 5].map(messageAt)
    const adapter = {
      self: () => "500",
      history: async (_chat: string, { limit, before }: { limit: number; before?: string }) => {
        const older = history.filter((one) => before === undefined || Number(one.id) < Number(before))
        const items = older.slice(-limit)
        await store.messages.saveMessages(account, "7", items, { via: "history" })
        return { items, hasMore: older.length > items.length }
      },
    } as unknown as MessengerAdapter
    const deps: ServiceDeps = {
      ...storedDeps(messenger, store, account, guard),
      offline: false,
      connection: async () => adapter,
    }
    const service = archiveService(deps)

    const fetched = await service.fetch("Book club", {
      limit: 1000,
      pageSize: 100,
      pauseMs: 0,
      note: () => {},
      stop: new AbortController().signal,
      onPage: () => {},
    })
    const exported = await service.export("book club")

    expect(fetched).toMatchObject({ chat: "7", fetched: 5, complete: true, ranges: [{ from: 1, to: 5 }] })
    expect(exported.title).toBe("Book club")
    expect(exported.messages.map((one) => one.id)).toEqual(["1", "2", "3", "4", "5"])
    expect(await service.held("7")).toEqual([{ from: 1, to: 5 }])
    expect(await store.sync.syncState(account, historyStartKey("7"))).toMatchObject({ value: "1" })
    expect(await store.sync.syncState(account, fetchedKey("7"))).toMatchObject({ value: "5" })
  })
})

describe("the archive service's progress", () => {
  it("says how far back a fetch got by date, never by a message key", async () => {
    const store = await emptyStore()
    const history = [1, 2, 3, 4, 5].map(messageAt)
    const adapter = {
      self: () => "500",
      history: async (_chat: string, { limit, before }: { limit: number; before?: string }) => {
        const older = history.filter((one) => before === undefined || Number(one.id) < Number(before))
        const items = older.slice(-limit)
        await store.messages.saveMessages(account, "7", items, { via: "history" })
        return { items, hasMore: older.length > items.length }
      },
    } as unknown as MessengerAdapter
    const notes: string[] = []
    await archiveService({
      ...storedDeps(messenger, store, account, guard),
      offline: false,
      connection: async () => adapter,
    }).fetch("7", {
      limit: 1000,
      pageSize: 2,
      pauseMs: 0,
      note: (message) => notes.push(message),
      stop: new AbortController().signal,
      onPage: () => {},
    })
    expect(notes.filter((note) => note.includes("so far"))).toEqual([
      "2 messages so far, back to 2026-09-27",
      "4 messages so far, back to 2026-09-27",
    ])
  })
})

describe("fetching every chat", () => {
  it("walks the chats most recently active first, counts a failing chat and goes on", async () => {
    const store = await emptyStore()
    const quiet = { ...chat, id: "8", title: "Quiet", lastMessageAt: "2026-01-01T00:00:00.000Z" }
    const broken = { ...chat, id: "9", title: "Broken", lastMessageAt: "2026-05-01T00:00:00.000Z" }
    const asked: string[] = []
    const adapter = {
      self: () => "500",
      chats: async () => ({ items: [quiet, broken, chat], hasMore: false }),
      history: async (reference: string) => {
        asked.push(reference)
        if (reference === "9") throw new Error("private provider detail")
        const items = [messageAt(1)].map((one) => ({ ...one, chatId: reference }))
        await store.messages.saveMessages(account, reference, items, { via: "history" })
        return { items, hasMore: false }
      },
    } as unknown as MessengerAdapter
    const service = archiveService({
      ...storedDeps(messenger, store, account, guard),
      offline: false,
      connection: async () => adapter,
    })

    const all = await service.fetchAll({
      limit: 100,
      pageSize: 100,
      pauseMs: 0,
      note: () => {},
      stop: new AbortController().signal,
      onPage: () => {},
    })

    expect(asked).toEqual(["7", "9", "8"])
    expect(all).toMatchObject({ chats: 3, fetched: 2, complete: false })
    expect(all.items.map(({ chat, error }) => [chat, error ?? null])).toEqual([
      ["7", null],
      ["9", "generic_failure"],
      ["8", null],
    ])
    expect(JSON.stringify(all)).not.toContain("private provider detail")
  })
  it("passes a chat already held to its newest message without asking for it again", async () => {
    const store = await emptyStore()
    const history = [1, 2, 3].map(messageAt)
    let lastMessageAt = history[2]?.timestamp ?? null
    const asked: string[] = []
    const adapter = {
      self: () => "500",
      chats: async () => ({ items: [{ ...chat, lastMessageAt }], hasMore: false }),
      history: async (reference: string, { limit, before }: { limit: number; before?: string }) => {
        asked.push(before ?? "newest")
        const older = history.filter((one) => before === undefined || Number(one.id) < Number(before))
        const items = older.slice(-limit)
        await store.messages.saveMessages(account, reference, items, { via: "history" })
        return { items, hasMore: older.length > items.length }
      },
    } as unknown as MessengerAdapter
    const service = archiveService({
      ...storedDeps(messenger, store, account, guard),
      offline: false,
      connection: async () => adapter,
    })
    const run = () =>
      service.fetchAll({
        limit: 100,
        pageSize: 100,
        pauseMs: 0,
        note: () => {},
        stop: new AbortController().signal,
        onPage: () => {},
      })

    expect((await run()).items).toEqual([{ chat: "7", title: "Book club", fetched: 3, complete: true }])
    expect(await run()).toMatchObject({ complete: true, items: [{ chat: "7", fetched: 0, current: true }] })
    expect(asked).toEqual(["newest"])

    history.push(messageAt(4))
    lastMessageAt = history[3]?.timestamp ?? null
    expect((await run()).items).toEqual([{ chat: "7", title: "Book club", fetched: 4, complete: true }])
    expect(asked).toEqual(["newest", "newest"])
  })

  it("saves the thread replies history leaves out, holding no stretch, and never passes a chat that has them", async () => {
    const store = await emptyStore()
    const history = [1, 2, 3].map(messageAt)
    const reply = (id: number): Message => ({ ...messageAt(id), threadId: "2" })
    let pending = [reply(50)]
    const since: (number | undefined)[] = []
    const adapter = {
      self: () => "500",
      chats: async () => ({ items: [{ ...chat, lastMessageAt: history[2]?.timestamp ?? null }], hasMore: false }),
      history: async (reference: string, { limit, before }: { limit: number; before?: string }) => {
        const older = history.filter((one) => before === undefined || Number(one.id) < Number(before))
        const items = older.slice(-limit)
        await store.messages.saveMessages(account, reference, items, { via: "history" })
        return { items, hasMore: older.length > items.length }
      },
      threadReplies: async (_chat: string, window: { since?: number }) => {
        since.push(window.since)
        const answer = pending
        pending = []
        return answer
      },
    } as unknown as MessengerAdapter
    const service = archiveService({
      ...storedDeps(messenger, store, account, guard),
      offline: false,
      connection: async () => adapter,
    })
    const run = () =>
      service.fetchAll({
        limit: 100,
        pageSize: 100,
        pauseMs: 0,
        note: () => {},
        stop: new AbortController().signal,
        onPage: () => {},
      })
    const held = async () => (await store.messages.messages(account, "7", { limit: 100 })).items.map((one) => one.id)

    expect((await run()).items).toEqual([{ chat: "7", title: "Book club", fetched: 4, complete: true }])
    expect(await held()).toEqual(["1", "2", "3", "50"])
    expect(await store.sync.ranges(account, "7")).toEqual([{ from: 1, to: 3 }])
    await run()
    expect(await held()).toEqual(["1", "2", "3", "50"])
    pending = [reply(51)]
    await run()
    expect(await held()).toEqual(["1", "2", "3", "50", "51"])
    expect(await store.sync.ranges(account, "7")).toEqual([{ from: 1, to: 3 }])
    expect(since).toHaveLength(3)
    expect(since[0]).toBeUndefined()
    expect(since.slice(1).every((one) => typeof one === "number")).toBe(true)
  })

  it("saves thread replies batch by batch, and a sync stopped between them keeps the first and reads again", async () => {
    const store = await emptyStore()
    const history = [1, 2, 3].map(messageAt)
    const reply = (id: number): Message => ({ ...messageAt(id), threadId: "2" })
    const stop = new AbortController()
    const since: (number | undefined)[] = []
    const adapter = {
      self: () => "500",
      chats: async () => ({ items: [{ ...chat, lastMessageAt: history[2]?.timestamp ?? null }], hasMore: false }),
      history: async (reference: string) => {
        await store.messages.saveMessages(account, reference, history, { via: "history" })
        return { items: history, hasMore: false }
      },
      // Async, as the flood wrapper makes every adapter method: the batches arrive inside a promise.
      threadReplies: async (_chat: string, window: { since?: number }) => {
        since.push(window.since)
        return (async function* () {
          // The stop comes while the first batch is read.
          stop.abort()
          yield [reply(50)]
          yield [reply(51)]
        })()
      },
    } as unknown as MessengerAdapter
    const service = archiveService({
      ...storedDeps(messenger, store, account, guard),
      offline: false,
      connection: async () => adapter,
    })
    const run = (signal: AbortSignal) =>
      service.fetchAll({ limit: 100, pageSize: 100, pauseMs: 0, note: () => {}, stop: signal, onPage: () => {} })
    const held = async () => (await store.messages.messages(account, "7", { limit: 100 })).items.map((one) => one.id)

    await run(stop.signal)
    expect(await held()).toEqual(["1", "2", "3", "50"])
    await run(new AbortController().signal)
    expect(await held()).toEqual(["1", "2", "3", "50", "51"])
    expect(since).toEqual([undefined, undefined])
  })

  it("still asks for a chat whose stored history does not reach back as far as the run wants", async () => {
    const store = await emptyStore()
    await store.messages.saveMessages(account, "7", [messageAt(5)], { via: "history" })
    await store.sync.markRange(account, "7", 5, 5)
    const asked: string[] = []
    const adapter = {
      self: () => "500",
      chats: async () => ({ items: [{ ...chat, lastMessageAt: messageAt(5).timestamp }], hasMore: false }),
      history: async (reference: string) => {
        asked.push(reference)
        return { items: [messageAt(5)], hasMore: false }
      },
    } as unknown as MessengerAdapter
    const service = archiveService({
      ...storedDeps(messenger, store, account, guard),
      offline: false,
      connection: async () => adapter,
    })

    await service.fetchAll({
      limit: 100,
      pageSize: 100,
      pauseMs: 0,
      note: () => {},
      stop: new AbortController().signal,
      onPage: () => {},
    })

    expect(asked).toEqual(["7"])
  })

  it("sits out a short wait the chat list asks for, then fetches", async () => {
    const store = await emptyStore()
    let listed = 0
    const adapter = {
      self: () => "500",
      chats: async () => {
        listed += 1
        if (listed === 1) throw new CliError("rate_limited", "provider asks to wait", { retry_after_ms: 5 })
        return { items: [chat], hasMore: false }
      },
      history: async () => {
        await store.messages.saveMessages(account, "7", [messageAt(1)], { via: "history" })
        return { items: [messageAt(1)], hasMore: false }
      },
    } as unknown as MessengerAdapter
    const notes: string[] = []
    const service = archiveService({
      ...storedDeps(messenger, store, account, guard),
      offline: false,
      connection: async () => adapter,
    })

    const all = await service.fetchAll({
      limit: 100,
      pageSize: 100,
      pauseMs: 0,
      note: (message) => notes.push(message),
      stop: new AbortController().signal,
      onPage: () => {},
    })

    expect(listed).toBe(2)
    expect(all).toMatchObject({ chats: 1, fetched: 1 })
    expect(notes.some((note) => note.startsWith("asked to wait"))).toBe(true)
  })
})

describe("muted chats in --all", () => {
  const options = {
    limit: 100,
    pageSize: 100,
    pauseMs: 0,
    note: () => {},
    stop: new AbortController().signal,
    onPage: () => {},
  }
  const walking = async (deps: Partial<ServiceDeps> = {}) => {
    const store = await emptyStore()
    const muted = { ...chat, id: "8", title: "Noisy", muted: true }
    const ended = { ...chat, id: "9", title: "Was muted", muted: true, mutedUntil: "2020-01-01T00:00:00.000Z" }
    const kept = { ...chat, id: "10", title: "Muted, kept", muted: true, mutedUntil: "2999-01-01T00:00:00.000Z" }
    await store.chats.saveChats(account, [kept])
    await store.chats.setHistoryIncluded(account, "10", true)
    const asked: string[] = []
    const adapter = {
      self: () => "500",
      chats: async () => ({ items: [chat, muted, ended, kept], hasMore: false }),
      history: async (reference: string) => {
        asked.push(reference)
        const items = [{ ...messageAt(1), chatId: reference }]
        await store.messages.saveMessages(account, reference, items, { via: "history" })
        return { items, hasMore: false }
      },
    } as unknown as MessengerAdapter
    const service = archiveService({
      ...storedDeps(messenger, store, account, guard),
      offline: false,
      connection: async () => adapter,
      ...deps,
    })
    const totals: number[] = []
    const all = await service.fetchAll({ ...options, onChat: ({ chats }) => totals.push(chats) })
    return { all, asked: asked.sort(), totals }
  }

  it("leaves out a muted chat, counts it, and still reads an ended mute and a chat kept in full", async () => {
    const { all, asked, totals } = await walking()

    expect(asked).toEqual(["10", "7", "9"])
    expect(all).toMatchObject({ chats: 3, complete: true, limited: { muted: 1 } })
    expect(all.items.map((one) => one.chat)).not.toContain("8")
    expect(new Set(totals)).toEqual(new Set([3]))
  })

  it("reads muted chats for one run with withMuted, whatever history_muted says", async () => {
    const store = await emptyStore()
    const asked: string[] = []
    const adapter = {
      self: () => "500",
      chats: async () => ({ items: [{ ...chat, muted: true }], hasMore: false }),
      history: async (reference: string) => {
        asked.push(reference)
        return { items: [], hasMore: false }
      },
    } as unknown as MessengerAdapter
    const service = archiveService({
      ...storedDeps(messenger, store, account, guard),
      offline: false,
      historyMuted: false,
      connection: async () => adapter,
    })

    await service.fetchAll({ ...options, withMuted: true })

    expect(asked).toEqual(["7"])
  })

  it("reads muted chats too with history_muted", async () => {
    const { all, asked } = await walking({ historyMuted: true })

    expect(asked).toEqual(["10", "7", "8", "9"])
    expect(all.limited).toBeUndefined()
  })
})

describe("what a search says about the archive", () => {
  it("counts what it searched, lists the chats a fetch would improve and names the one command", async () => {
    const store = await emptyStore()
    const quiet = { ...chat, id: "8", title: "Quiet", lastMessageAt: "2026-01-01T00:00:00.000Z" }
    await store.chats.saveChats(account, [quiet])
    await store.messages.saveMessages(account, "8", [{ ...messageAt(9), chatId: "8" }], { via: "context" })
    const history = [1, 2, 3, 4, 5].map(messageAt)
    const adapter = {
      self: () => "500",
      history: async () => {
        await store.messages.saveMessages(account, "7", history, { via: "history" })
        return { items: history, hasMore: false }
      },
    } as unknown as MessengerAdapter
    const deps = {
      ...storedDeps({ ...messenger, app: { command: "chat" } } as Messenger, store, account, guard),
      offline: false,
      connection: async () => adapter,
    }
    const options = { limit: 100, pageSize: 100, pauseMs: 0, note: () => {}, onPage: () => {} }
    await archiveService(deps).fetch("7", { ...options, stop: new AbortController().signal })
    await store.searchIndex.fillSearchIndex()
    await store.searchIndex.fillStems()
    const search = (query: { chat?: string }) =>
      servicesFor(deps).messages.search({ text: "chapter", limit: 20, ...query })

    const everywhere = await search({})
    const one = await search({ chat: "8" })
    const fetched = await search({ chat: "7" })

    expect(everywhere.coverage).toMatchObject({
      messages: 6,
      coveredChats: 2,
      chats: { complete: 1, neverFetched: 1 },
      attention: [{ chatId: "8", title: "Quiet", state: "unknown" }],
      next: "chat messages sync 8",
    })
    expect(one.coverage?.next).toBe("chat messages sync 8")
    expect(fetched.coverage).toMatchObject({ messages: 5, attention: [], next: null })
  })

  // A store built from an export said "searched 954,242 messages in 376 chats — 376 never fetched" on every empty search.
  it("does not count a chat an import filled as never fetched", async () => {
    const neverFetched = async (via: string) => {
      const store = await emptyStore()
      await store.chats.saveChats(account, [{ ...chat, id: "9", title: "Exported" }])
      await store.messages.saveMessages(
        account,
        "9",
        [1, 2].map((at) => ({ ...messageAt(at), chatId: "9" })),
        { via },
      )
      await store.searchIndex.fillSearchIndex()
      await store.searchIndex.fillStems()
      const deps = storedDeps({ ...messenger, app: { command: "chat" } } as Messenger, store, account, guard)
      const found = await servicesFor(deps).messages.search({ text: "chapter", limit: 20 })
      return found.coverage?.chats.neverFetched
    }

    expect(await neverFetched("import")).toBe(((await neverFetched("context")) ?? 0) - 1)
  })
})

describe("the inbox service", () => {
  it("refuses inbox offline, before anything is opened", async () => {
    const service = inboxService(storedDeps(messenger, await emptyStore(), account, guard))

    await expect(service.read({ limit: 20 })).rejects.toThrow(/`inbox` asks the messenger/)
  })

  it("reviews offline from the store, marked offline and never complete", async () => {
    const service = inboxService(storedDeps(messenger, await emptyStore(), account, guard))

    expect(await service.review({ since: 0 })).toMatchObject({ offline: true, complete: false, chats: [] })
  })
})

it("keeps earlier history pages and tells the caller when and where to resume", async () => {
  const store = await emptyStore()
  let calls = 0
  const adapter = {
    self: () => "500",
    history: async () => {
      calls += 1
      if (calls > 1) throw new CliError("rate_limited", "provider asks to wait", { retry_after_ms: 600000 })
      const items = [messageAt(5), messageAt(4)]
      await store.messages.saveMessages(account, "7", items, { via: "history" })
      return { items, hasMore: true }
    },
  } as unknown as MessengerAdapter
  const service = archiveService({
    ...storedDeps(messenger, store, account, guard),
    offline: false,
    connection: async () => adapter,
  })
  const result = await service.fetch("7", {
    limit: 100,
    pageSize: 2,
    pauseMs: 0,
    note: () => {},
    stop: new AbortController().signal,
    onPage: () => {},
  })
  expect(result).toMatchObject({
    fetched: 2,
    complete: false,
    ranges: [{ from: 4, to: 5 }],
    resume: { before: "4" },
    issue: { code: "rate_limited", retry_after_ms: 600000 },
  })
  expect(calls).toBe(2)
})

it("fails the fetch when the first page fails, as there is nothing to resume", async () => {
  const store = await emptyStore()
  const adapter = {
    self: () => "500",
    history: async () => {
      throw new CliError("validation_error", "give --from <message link>")
    },
  } as unknown as MessengerAdapter
  const service = archiveService({
    ...storedDeps(messenger, store, account, guard),
    offline: false,
    connection: async () => adapter,
  })
  await expect(
    service.fetch("7", {
      limit: 100,
      pageSize: 2,
      pauseMs: 0,
      note: () => {},
      stop: new AbortController().signal,
      onPage: () => {},
    }),
  ).rejects.toMatchObject({ code: "validation_error" })
})

describe("the history limits on a fetch", () => {
  const DAY = 24 * 60 * 60 * 1000
  const limits = { dialogDays: 1095, groupDays: 365, groupMembersMax: 50 }
  const old = (id: number, daysAgo: number, chatId = "7"): Message => ({
    ...messageAt(id),
    chatId,
    timestamp: new Date(Date.now() - daysAgo * DAY).toISOString(),
  })
  const reading = (store: MessageStore, history: Message[], asked: string[]) =>
    ({
      self: () => "500",
      history: async (reference: string, { limit, before }: { limit: number; before?: string }) => {
        asked.push(reference)
        const older = history.filter((one) => before === undefined || Number(one.id) < Number(before))
        const items = older.slice(-limit)
        await store.messages.saveMessages(account, reference, items, { via: "history" })
        return { items, hasMore: older.length > items.length }
      },
    }) as unknown as MessengerAdapter
  const options = {
    limit: 1000,
    pageSize: 2,
    pauseMs: 0,
    note: () => {},
    stop: new AbortController().signal,
    onPage: () => {},
  }

  it("reads a group only to its window's start, and records that it stopped there", async () => {
    const store = await emptyStore()
    const asked: string[] = []
    const history = [old(1, 900), old(2, 800), old(3, 400), old(4, 10), old(5, 1)]
    const service = archiveService({
      ...storedDeps(messenger, store, account, guard),
      offline: false,
      historyLimits: limits,
      connection: async () => reading(store, history, asked),
    })

    const one = await service.fetch("7", options)

    expect(one.limited).toBe("older_than_window")
    const kept = (await store.messages.messages(account, "7", { limit: 100 })).items.map((message) => message.id)
    expect(kept).not.toContain("1")
    expect(await store.chats.historySkips(account)).toEqual([
      expect.objectContaining({ chatId: "7", reason: "older_than_window", unread: true }),
    ])
  })

  it("does not read a group above the members cap, and reads it in full with --full-history", async () => {
    const store = await emptyStore()
    await store.chats.saveChats(account, [{ ...chat, participantsCount: 214 }])
    const asked: string[] = []
    const history = [old(1, 900), old(2, 1)]
    const service = archiveService({
      ...storedDeps(messenger, store, account, guard),
      offline: false,
      historyLimits: limits,
      connection: async () => reading(store, history, asked),
    })

    const skipped = await service.fetch("7", options)
    expect(skipped).toMatchObject({ fetched: 0, limited: "group_too_large" })
    expect(asked).toEqual([])
    expect(await store.chats.historySkips(account)).toEqual([
      expect.objectContaining({ chatId: "7", reason: "group_too_large", members: 214 }),
    ])

    const full = await service.fetch("7", { ...options, fullHistory: true })
    expect(full.limited).toBeUndefined()
    expect(full.fetched).toBe(2)
  })

  it("counts in --all what the limits left unread or read only to the window", async () => {
    const store = await emptyStore()
    const asked: string[] = []
    const big = { ...chat, id: "8", title: "Town square", participantsCount: 214 }
    await store.chats.saveChats(account, [big])
    const history = [old(1, 900), old(2, 800), old(3, 1)]
    const adapter = {
      ...(reading(store, history, asked) as object),
      chats: async () => ({ items: [chat, big], hasMore: false }),
    } as unknown as MessengerAdapter
    const service = archiveService({
      ...storedDeps(messenger, store, account, guard),
      offline: false,
      historyLimits: limits,
      connection: async () => adapter,
    })

    const all = await service.fetchAll(options)

    expect(asked).not.toContain("8")
    expect(all.limited).toEqual({ groupTooLarge: 1, olderThanWindow: 1 })
    expect(all.items.find((one) => one.chat === "8")).toMatchObject({ limited: "group_too_large", complete: true })
  })
})

describe("refreshing threads one root at a time", () => {
  const replyTo = (root: number, id: number, at = messageAt(id).timestamp): Message => ({
    ...messageAt(id),
    timestamp: at,
    threadId: String(root),
    threadRootId: String(root),
  })

  const threaded = (store: MessageStore, history: Message[], threads: Map<string, Message[]>, recent: string[]) => {
    const asked: { root: string; after?: number }[] = []
    const stop = { when: (_root: string) => false, controller: new AbortController() }
    const rootOf = (id: string) => {
      const replies = threads.get(id)
      return replies?.length ? { id, lastReplyAt: replies.at(-1)?.timestamp } : undefined
    }
    const adapter = {
      self: () => "500",
      chats: async () => ({ items: [{ ...chat, lastMessageAt: history.at(-1)?.timestamp ?? null }], hasMore: false }),
      history: async (reference: string, { limit, before }: { limit: number; before?: string }) => {
        const older = history.filter((one) => before === undefined || Number(one.id) < Number(before))
        const items = older.slice(-limit)
        await store.messages.saveMessages(account, reference, items, { via: "history" })
        return { items, hasMore: older.length > items.length }
      },
      threadReplies: async () => {
        throw new Error("read through rootReplies when the messenger has it")
      },
      threadRootsIn: async (chatId: string, messages: readonly Message[]) => {
        expect(chatId).toBe("7")
        return messages.flatMap((one) => rootOf(one.id) ?? [])
      },
      recentThreadRoots: async (...args: unknown[]) => {
        expect(args).toEqual(["7"])
        return recent.flatMap((id) => rootOf(id) ?? [])
      },
      rootReplies: async (chatId: string, root: string, window: { after?: number }) => {
        expect(chatId).toBe("7")
        const replies = threads.get(root)
        if (!replies) throw new Error(`no thread ${root}`)
        asked.push({ root, ...window })
        if (stop.when(root)) stop.controller.abort()
        const { after } = window
        return replies.filter((one) => after === undefined || Date.parse(one.timestamp) > after)
      },
    } as unknown as MessengerAdapter
    return { adapter, asked, stop }
  }

  const serviceOf = (store: MessageStore, adapter: MessengerAdapter) =>
    archiveService({ ...storedDeps(messenger, store, account, guard), offline: false, connection: async () => adapter })
  const options = (more: { limit?: number; pageSize?: number; stop?: AbortSignal } = {}) => ({
    limit: more.limit ?? 100,
    pageSize: more.pageSize ?? 100,
    pauseMs: 0,
    note: () => {},
    stop: more.stop ?? new AbortController().signal,
    onPage: () => {},
  })
  const held = async (store: MessageStore) =>
    (await store.messages.messages(account, "7", { limit: 100 })).items.map((one) => one.id)

  it("reads every root on the first sync, then only a root answered since, from the last sync on", async () => {
    const store = await emptyStore()
    const threads = new Map([
      ["2", [replyTo(2, 50)]],
      ["3", [replyTo(3, 51)]],
    ])
    const { adapter, asked } = threaded(store, [1, 2, 3].map(messageAt), threads, ["3"])
    const service = serviceOf(store, adapter)

    expect((await service.fetchAll(options())).items).toEqual([
      { chat: "7", title: "Book club", fetched: 5, complete: true },
    ])
    expect(asked).toEqual([{ root: "2" }, { root: "3" }])
    expect(await held(store)).toEqual(["1", "2", "3", "50", "51"])

    asked.length = 0
    await service.fetchAll(options())
    expect(asked).toEqual([])

    const point = Number((await store.sync.syncState(account, "threads:7"))?.value)
    threads.get("3")?.push(replyTo(3, 52, new Date(point + 1000).toISOString()))
    await service.fetchAll(options())
    expect(asked).toEqual([{ root: "3", after: point - 60_000 }])
    expect(await held(store)).toEqual(["1", "2", "3", "50", "51", "52"])
    expect(await store.sync.ranges(account, "7")).toEqual([{ from: 1, to: 3 }])
  })

  it("reads a new reply to a root only the recent list names, on a page the store already holds", async () => {
    const store = await emptyStore()
    const threads = new Map([["1", [replyTo(1, 50)]]])
    const { adapter, asked } = threaded(store, [1, 2, 3, 4].map(messageAt), threads, ["1"])
    const service = serviceOf(store, adapter)

    await service.fetchAll(options({ pageSize: 2 }))
    expect(asked).toEqual([{ root: "1" }])
    const point = Number((await store.sync.syncState(account, "threads:7"))?.value)
    threads.get("1")?.push(replyTo(1, 51, new Date(point + 1000).toISOString()))
    asked.length = 0
    await service.fetchAll(options({ pageSize: 2 }))
    expect(asked).toEqual([{ root: "1", after: point - 60_000 }])
    expect(await held(store)).toEqual(["1", "2", "3", "4", "50", "51"])
  })

  it("reads a root whole when a later sync first reaches it on an older page", async () => {
    const store = await emptyStore()
    const threads = new Map([["2", [replyTo(2, 50)]]])
    const { adapter, asked } = threaded(store, [1, 2, 3, 4, 5, 6].map(messageAt), threads, [])
    const service = serviceOf(store, adapter)

    await service.fetch("7", options({ limit: 2, pageSize: 2 }))
    expect(asked).toEqual([])
    await service.fetch("7", options({ pageSize: 2 }))
    expect(asked).toEqual([{ root: "2" }])
    expect(await held(store)).toContain("50")
  })

  it("keeps the threads it saved when stopped between them, and reads from the same point next time", async () => {
    const store = await emptyStore()
    const threads = new Map([
      ["2", [replyTo(2, 50)]],
      ["3", [replyTo(3, 51)]],
    ])
    const { adapter, asked, stop } = threaded(store, [1, 2, 3].map(messageAt), threads, [])
    const service = serviceOf(store, adapter)

    stop.when = (root) => root === "2"
    await service.fetch("7", options({ stop: stop.controller.signal }))
    expect(asked).toEqual([{ root: "2" }])
    expect(await held(store)).toEqual(["1", "2", "3", "50"])
    expect(await store.sync.syncState(account, "threads:7")).toBeUndefined()

    stop.when = () => false
    await service.fetch("7", options())
    expect(asked).toEqual([{ root: "2" }, { root: "2" }, { root: "3" }])
    expect(await held(store)).toEqual(["1", "2", "3", "50", "51"])
  })
})
