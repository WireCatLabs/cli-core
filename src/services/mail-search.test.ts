import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { formatLocator } from "../domain/locator.js"
import type { AttachmentInput, EmailInput } from "../store/index.js"
import { openCache } from "../store/open.js"
import { type AccountKey, type MessageStore, openStore, type ScoredHit } from "../store/store.js"
import { storeOnlyDeps } from "./deps.js"
import { embeddingsService } from "./embeddings.js"
import { mergeMail } from "./mail-search.js"
import { searchStore } from "./messages-archive-search.js"
import { personContext } from "./person-context.js"

const MAIL: AccountKey = { provider: "email", account: "owner@example.com" }
const live: MessageStore[] = []
afterEach(async () => {
  for (const store of live.splice(0)) await store.close()
})

const at = (day: number) => Date.UTC(2026, 0, day, 9)

const file = (name: string, text: string): AttachmentInput => ({
  position: 0,
  kind: "file",
  mime: "application/pdf",
  name,
  title: null,
  url: null,
  size: 2048,
  width: null,
  height: null,
  duration: null,
  providerRef: { part: 2 },
  localPath: null,
  text,
  normalizedText: null,
  extraction: "text",
  extractor: "pdf:unpdf",
  extractionError: null,
  contentSha256: null,
  extractedAt: at(1),
})

const email = (externalId: string, overrides: Partial<EmailInput>): EmailInput => ({
  externalId,
  subject: "Quarterly planning",
  from: { address: "alice@example.com", name: "Alice Example" },
  to: [{ address: "owner@example.com", name: null }],
  sentAt: at(5),
  receivedAt: at(5),
  bodyText: "Let us agree on the roadmap before Friday.",
  ...overrides,
})

/** Thread-1 and thread-2 in the mail tables; thread-0 only as an older import's messages. */
const seeded = async () => {
  const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "mail-search-")), "store.db") })
  live.push(store)
  const accountId = await store.accounts.saveAccount(MAIL, { name: null })
  await store.mail.saveThread({
    accountId,
    externalId: "thread-1",
    now: at(10),
    emails: [
      email("<one@example.com>", {}),
      email("<two@example.com>", {
        subject: "Re: Quarterly planning",
        from: { address: "bob@example.com", name: "Bob Sample" },
        sentAt: at(7),
        receivedAt: at(7),
        bodyText: "Budget attached, see https://example.com/budget",
        attachments: [file("budget.pdf", "Invoice total for the offsite")],
      }),
    ],
  })
  await store.mail.saveThread({
    accountId,
    externalId: "thread-2",
    now: at(10),
    emails: [
      email("<three@example.com>", {
        subject: "Lunch",
        sentAt: at(20),
        receivedAt: at(20),
        bodyText: "The kitchen plans a new menu.",
      }),
    ],
  })
  await store.chats.saveChats(MAIL, [
    {
      id: "thread-0",
      title: "Old notes",
      kind: "dialog",
      unreadCount: null,
      lastMessageAt: null,
      participantsCount: 2,
    },
  ])
  const old = (id: string, text: string) => ({
    id,
    chatId: "thread-0",
    senderId: "alice@example.com",
    senderName: "Alice Example",
    timestamp: new Date(at(2)).toISOString(),
    editedAt: null,
    text,
    outgoing: false,
    attachments: [],
    replyTo: null,
    forwardedFrom: null,
    reactions: null,
  })
  await store.messages.saveMessages(MAIL, "thread-0", [old("<zero@example.com>", "Old notes\n\nThe roadmap draft.")], {
    via: "himalaya",
  })
  return { store, accountId }
}

const search = async (store: MessageStore, text: string, extra: { chat?: string; newest?: boolean } = {}) =>
  searchStore(store, MAIL, { text, kind: "mail", limit: 10, ...extra })
const found = async (store: MessageStore, text: string, extra: { chat?: string; newest?: boolean } = {}) =>
  (await search(store, text, extra)).items.map(({ id }) => id)

describe("search mail over the mail tables", () => {
  it("finds words in the subject and body, and older mail still stored as messages", async () => {
    const { store } = await seeded()
    expect((await found(store, "roadmap")).sort()).toEqual(["<one@example.com>", "<zero@example.com>"])
    const [hit] = (await search(store, "lunch")).items
    expect(hit).toMatchObject({
      id: "<three@example.com>",
      chatId: "thread-2",
      chatTitle: "Lunch",
      senderId: "alice@example.com",
      senderName: "Alice Example",
      text: "Lunch\n\nThe kitchen plans a new menu.",
      locator: formatLocator({ ...MAIL, chat: "thread-2", message: "<three@example.com>" }),
    })
  })

  it("matches stems, prefixes and phrases", async () => {
    const { store } = await seeded()
    expect(await found(store, "planning")).toEqual(expect.arrayContaining(["<three@example.com>", "<one@example.com>"]))
    expect(await found(store, "kitch*")).toEqual(["<three@example.com>"])
    expect(await found(store, '"new menu"')).toEqual(["<three@example.com>"])
  })

  it("filters by sender, thread, date, tag, link and attachment", async () => {
    const { store } = await seeded()
    expect(await found(store, 'from:"bob@example.com"')).toEqual(["<two@example.com>"])
    expect(await found(store, 'from:"Bob Sample"')).toEqual(["<two@example.com>"])
    expect(await found(store, "roadmap OR budget", { chat: "Quarterly planning" })).toEqual([
      "<two@example.com>",
      "<one@example.com>",
    ])
    expect(await found(store, "chat:thread-2")).toEqual(["<three@example.com>"])
    expect(await found(store, "date:[2026-01-15 TO 2026-01-31]")).toEqual(["<three@example.com>"])
    expect(await found(store, "has:link")).toEqual(["<two@example.com>"])
    expect(await found(store, "has:attachment")).toEqual(["<two@example.com>"])
    expect(await found(store, "filename:budget.pdf")).toEqual(["<two@example.com>"])
    expect(await found(store, "content:invoice")).toEqual(["<two@example.com>"])

    await store.tags.addTags(MAIL, { type: "chat", chatId: "thread-2" }, ["food"])
    expect(await found(store, "tag:food")).toEqual(["<three@example.com>"])
    expect(await found(store, "tag:fo*")).toEqual(["<three@example.com>"])
    expect(await found(store, "tag:x*")).toEqual([])
  })

  it("filters by recipients, mailbox and subject", async () => {
    const { store, accountId } = await seeded()
    await store.mail.saveThread({
      accountId,
      externalId: "thread-3",
      now: at(12),
      emails: [
        email("<four@example.com>", {
          subject: "Roadmap review",
          bodyText: "Agenda attached.",
          sentAt: at(9),
          receivedAt: at(9),
          to: [{ address: "carol@example.com", name: "Carol Example" }],
          cc: [],
          bcc: [{ address: "bob@example.com", name: "Bob Sample" }],
          mailboxes: [{ externalId: "Label_1", name: "Projects", kind: "label" }],
        }),
      ],
    })
    const sorted = async (text: string) => (await found(store, text)).sort()

    expect(await sorted('to:"carol@example.com"')).toEqual(["<four@example.com>"])
    expect(await sorted("to:carol@example.com")).toEqual(["<four@example.com>"])
    expect(await sorted('to:"Carol Example"')).toEqual(["<four@example.com>"])
    expect(await sorted('bcc:"bob@example.com"')).toEqual(["<four@example.com>"])
    expect(await sorted('to:"owner@example.com" AND from:"bob@example.com"')).toEqual(["<two@example.com>"])
    expect(await sorted("mailbox:Projects")).toEqual(["<four@example.com>"])
    expect(await sorted("mailbox:label_1")).toEqual(["<four@example.com>"])
    expect(await sorted("mailbox:Proj*")).toEqual(["<four@example.com>"])
    expect(await sorted("label:*bel_?")).toEqual(["<four@example.com>"])
    expect(await sorted("to:Car*")).toEqual(["<four@example.com>"])
    expect(await sorted("bcc:*@example.com")).toEqual(["<four@example.com>"])
    expect(await sorted("from:*Sample")).toEqual(["<two@example.com>"])
    expect(await sorted("subject:road*")).toEqual(["<four@example.com>"])
    expect(await sorted("subject:rev*")).toEqual(["<four@example.com>"])
    await expect(sorted("subject:*view")).rejects.toThrow("subject:invoice*")
    expect(await sorted("content:invoi*")).toEqual(["<two@example.com>"])
    await expect(sorted("content:*voice")).rejects.toThrow("content:invoice*")
    const otherId = await store.accounts.saveAccount(
      { provider: "email", account: "other@example.com" },
      { name: null },
    )
    await store.mail.saveThread({
      accountId: otherId,
      externalId: "thread-other",
      now: at(12),
      emails: [
        email("<elsewhere@example.com>", {
          subject: "Lunch",
          bodyText: "Noon at the cafe.",
          mailboxes: [{ externalId: "Label_1", name: "Projects", kind: "label" }],
        }),
      ],
    })
    // One account's search reads every mail account; each email still matches only its own account's mailboxes.
    expect(await sorted("mailbox:Projects")).toEqual(["<elsewhere@example.com>", "<four@example.com>"])
    expect(await sorted("roadmap NOT mailbox:Projects")).toEqual(["<one@example.com>", "<zero@example.com>"])
    expect(await sorted("subject:roadmap")).toEqual(["<four@example.com>"])
    expect(await sorted("roadmap")).toEqual(["<four@example.com>", "<one@example.com>", "<zero@example.com>"])
    expect(await sorted('subject:"quarterly planning"')).toEqual(["<one@example.com>", "<two@example.com>"])

    const TG: AccountKey = { provider: "tg", account: "1" }
    await expect(searchStore(store, TG, { text: "subject:roadmap", limit: 5 })).rejects.toThrow(
      "subject: is a mail field",
    )
  })

  it("filters by read and starred state, and label: as mailbox:", async () => {
    const { store, accountId } = await seeded()
    await store.mail.saveThread({
      accountId,
      externalId: "thread-3",
      now: at(12),
      emails: [
        email("<four@example.com>", {
          read: false,
          flagged: true,
          mailboxes: [{ externalId: "Label_1", name: "Projects", kind: "label" }],
        }),
        email("<five@example.com>", {
          read: true,
          flagged: false,
          mailboxes: [{ externalId: "Label_2", name: "Счета", kind: "label" }],
        }),
      ],
    })
    const sorted = async (text: string) => (await found(store, text)).sort()

    expect(await sorted("is:unread")).toEqual(["<four@example.com>"])
    expect(await sorted("is:read")).toEqual(["<five@example.com>"])
    expect(await sorted("is:starred")).toEqual(["<four@example.com>"])
    expect(await sorted("roadmap -is:unread")).toEqual([
      "<five@example.com>",
      "<one@example.com>",
      "<zero@example.com>",
    ])
    expect(await sorted("label:projects")).toEqual(["<four@example.com>"])
    expect(await sorted("label:Label_1")).toEqual(["<four@example.com>"])
    expect(await sorted("label:СЧЕТА")).toEqual(["<five@example.com>"])
    await expect(search(store, "is:important")).rejects.toThrow("is takes unread, read, starred")

    const TG: AccountKey = { provider: "tg", account: "1" }
    await expect(searchStore(store, TG, { text: "is:unread", limit: 5 })).rejects.toThrow("is: is a mail field")
    await expect(searchStore(store, TG, { text: "list:news.example.com", limit: 5 })).rejects.toThrow(
      "list: is a mail field",
    )
  })

  it("finds a letter by its whole tracking link and by a quoted part of a link", async () => {
    const { store, accountId } = await seeded()
    await store.mail.saveThread({
      accountId,
      externalId: "thread-3",
      now: at(10),
      emails: [email("<news@example.com>", { bodyText: "Read https://news.example.com/click?id=1&utm_source=mail" })],
    })
    await store.mentions.rebuildMentions({ kinds: ["url"] })

    expect(await found(store, 'url:"https://news.example.com/click?id=1"')).toEqual(["<news@example.com>"])
    expect(await found(store, 'link:"/click?id=1"')).toEqual(["<news@example.com>"])
    expect(await found(store, 'link:"budget"')).toEqual(["<two@example.com>"])
    expect(await found(store, "domain:example.com")).toHaveLength(2)
    expect(await found(store, "link:click?id=1")).toEqual(["<news@example.com>"])
  })

  it("filters by mail type and reach, typing the mail the store has not typed yet", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "mail-types-search-")), "store.db")
    const typed = await openStore({ path })
    live.push(typed)
    const owner = await typed.accounts.saveAccount(MAIL, { name: null })
    await typed.mail.saveThread({
      accountId: owner,
      externalId: "thread-9",
      now: at(10),
      emails: [
        email("<order@example.com>", {
          subject: "Thank you for your order #4411",
          from: { address: "orders@shop.example.com", name: "Shop" },
        }),
        email("<bill@example.com>", {
          subject: "Your bill is ready",
          from: { address: "billing@phone.example.com", name: "Phone Co" },
        }),
        email("<team@example.com>", {
          subject: "All hands",
          to: Array.from({ length: 12 }, (_, i) => ({ address: `colleague${i}@example.com`, name: null })),
        }),
      ],
    })
    const untyped = await openCache(path)
    live.push({ close: async () => untyped.close() } as MessageStore)
    // A save types its mail; a store upgraded from before version 76 has none typed.
    untyped.exec("UPDATE emails SET mail_type = NULL, reach = NULL, type_signal = NULL")
    const left = () => Number(untyped.prepare("SELECT count(*) AS n FROM emails WHERE mail_type IS NULL").get()?.n)
    const sorted = async (text: string, on = typed) =>
      (await searchStore(on, MAIL, { text, kind: "mail", limit: 10 })).items.map(({ id }) => id).sort()

    expect(await sorted("roadmap")).toHaveLength(3)
    expect(left()).toBe(3)

    const readOnly = await openStore({ path, readOnly: true })
    live.push(readOnly)
    expect(await sorted("type:order OR type:BILL", readOnly)).toEqual(["<bill@example.com>", "<order@example.com>"])
    expect(left()).toBe(3)

    // A search never writes (NEED-169 A): the store's upkeep types the mail, as `store migrate` and `serve` run it.
    expect(await sorted("type:order OR type:BILL")).toEqual(["<bill@example.com>", "<order@example.com>"])
    expect(left()).toBe(3)
    await typed.searchIndex.upkeep()
    expect(left()).toBe(0)
    expect(await sorted("reach:group")).toEqual(["<team@example.com>"])
    expect(await sorted("roadmap -type:bill -reach:group")).toEqual(["<order@example.com>"])
    expect(await sorted("bill type:bill")).toEqual(["<bill@example.com>"])
    expect(await sorted("bill type:order")).toEqual([])

    const [hit] = (await searchStore(typed, MAIL, { text: "type:order", kind: "mail", limit: 1 })).items
    expect(hit?.email).toMatchObject({ mailType: "order", reach: "direct" })
    await expect(search(typed, "type:receipt")).rejects.toThrow("type takes auto_reply")
    await expect(search(typed, "reach:everyone")).rejects.toThrow("reach takes direct, group, broadcast")
    await expect(
      searchStore(typed, { provider: "tg", account: "1" }, { text: "type:order", limit: 5 }),
    ).rejects.toThrow("type: is a mail field")
  })

  it("keeps a read-only type search to one time limit, and works the untyped mail out again after a change", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "mail-types-budget-")), "store.db")
    const writer = await openStore({ path })
    live.push(writer)
    const owner = await writer.accounts.saveAccount(MAIL, { name: null })
    await writer.mail.saveThread({
      accountId: owner,
      externalId: "thread-9",
      now: at(10),
      emails: [
        email("<order@example.com>", {
          subject: "Thank you for your order #4411",
          from: { address: "orders@shop.example.com", name: "Shop" },
        }),
        email("<bill@example.com>", {
          subject: "Your bill is ready",
          from: { address: "billing@phone.example.com", name: "Phone Co" },
        }),
      ],
    })
    const raw = await openCache(path)
    live.push({ close: async () => raw.close() } as MessageStore)
    raw.exec("UPDATE emails SET mail_type = NULL, reach = NULL, type_signal = NULL")
    const readOnly = await openStore({ path, readOnly: true })
    live.push(readOnly)
    const search = () => searchStore(readOnly, MAIL, { text: "type:order", kind: "mail", limit: 10 })

    const real = performance.now.bind(performance)
    let calls = 0
    // Time leaps past the limit once the search has started: the page took it all, so its total gets none.
    const clock = vi.spyOn(performance, "now").mockImplementation(() => real() + (calls++ === 0 ? 0 : 60_500))
    const late = await search()
    clock.mockRestore()
    expect(late.items.map(({ id }) => id)).toEqual(["<order@example.com>"])
    expect(late.total).toEqual({ value: 1, relation: "gte" })
    expect((await search()).total).toEqual({ value: 1, relation: "eq" })

    raw.exec("UPDATE emails SET subject = 'Thank you for your order #4412' WHERE external_id = '<bill@example.com>'")
    expect((await search()).items.map(({ id }) => id).sort()).toEqual(["<bill@example.com>", "<order@example.com>"])
  })

  it("searches a read-only open whose mail still waits for its words", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "mail-read-only-")), "store.db")
    const store = await openStore({ path })
    live.push(store)
    const owner = await store.accounts.saveAccount(MAIL, { name: null })
    await store.mail.saveThread({
      accountId: owner,
      externalId: "thread-7",
      now: at(10),
      emails: [email("<plan@example.com>", { subject: "Roadmap for spring" })],
    })
    const raw = await openCache(path)
    live.push({ close: async () => raw.close() } as MessageStore)
    // As a writer that has not indexed its mail yet leaves it: the email queued, its thread not.
    raw.exec("INSERT INTO email_index_pending (indexable_type, id) SELECT 'email', id FROM emails")
    const readOnly = await openStore({ path, readOnly: true })
    live.push(readOnly)

    expect((await searchStore(readOnly, MAIL, { text: "roadmap", kind: "mail", limit: 5 })).items).toHaveLength(1)
  })

  it("refuses messenger-only fields", async () => {
    const { store } = await seeded()
    await expect(search(store, "kind:group")).rejects.toThrow("mail has no kind")
  })

  it("lists an email imported again once, from the mail tables", async () => {
    const { store, accountId } = await seeded()
    await store.mail.saveThread({
      accountId,
      externalId: "thread-0",
      now: at(11),
      emails: [email("<zero@example.com>", { subject: "Old notes", bodyText: "The roadmap draft.", sentAt: at(2) })],
    })
    const hits = (await search(store, "roadmap", { newest: true })).items
    expect(hits.map(({ id }) => id)).toEqual(["<one@example.com>", "<zero@example.com>"])
    expect(hits[1]?.chatTitle).toBe("Old notes")
  })

  it("purges a mail account with its mail, attachments, pieces and thread tags", async () => {
    const { store } = await seeded()
    await store.tags.addTags(MAIL, { type: "chat", chatId: "thread-2" }, ["food"])
    await store.mail.chunksToEmbed("test:model:2", { limit: 10 })
    await store.accounts.purge(MAIL)
    expect(await store.mail.threads({ includeDeleted: true })).toEqual([])
    expect(await store.mail.emails({ includeDeleted: true })).toEqual([])
    expect(await store.mail.chunksToEmbed("test:model:2", { limit: 10 })).toEqual([])
    expect(await store.accounts.accounts()).not.toContainEqual(MAIL)
  })

  it("leaves a deleted email out", async () => {
    const { store, accountId } = await seeded()
    await store.mail.markDeleted(accountId, ["<three@example.com>"], at(30))
    expect(await found(store, "lunch")).toEqual([])
  })

  it("finds mail in a search that names a messenger account too, and skips mail for a messenger field", async () => {
    const { store, accountId } = await seeded()
    const TG: AccountKey = { provider: "tg", account: "1" }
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
          timestamp: new Date(at(3)).toISOString(),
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
    const both = async (text: string) =>
      (await searchStore(store, TG, { text, accounts: [TG, MAIL], limit: 10 })).items.map(({ locator }) => locator)
    expect(await both("roadmap")).toEqual(
      expect.arrayContaining([
        formatLocator({ ...TG, chat: "5", message: "1" }),
        formatLocator({ ...MAIL, chat: "thread-1", message: "<one@example.com>" }),
      ]),
    )
    expect(await both("roadmap kind:group")).toEqual([formatLocator({ ...TG, chat: "5", message: "1" })])
    expect(
      (await searchStore(store, TG, { text: "roadmap kind:group", accounts: [TG, MAIL], limit: 10 })).skipped,
    ).toBe(undefined)
    await expect(searchStore(store, MAIL, { text: "to:nobody", kind: "mail", limit: 10 })).rejects.toThrow(
      "to:nobody — nobody matches",
    )
    await store.mail.setFlags(accountId, new Map([["<one@example.com>", { read: true }]]), at(11))
    expect(await both("roadmap is:read")).toEqual([
      formatLocator({ ...MAIL, chat: "thread-1", message: "<one@example.com>" }),
    ])
    await store.mail.saveThread({
      accountId,
      externalId: "thread-big",
      now: at(12),
      emails: [
        email("<big@example.com>", {
          bodyText: Array.from({ length: 10_001 }, (_, n) => `w${n.toString(36)}x`).join(" "),
        }),
      ],
    })
    const inside = await searchStore(store, TG, { text: "*oadma*", accounts: [TG, MAIL], limit: 10 })
    expect(inside.items.map(({ locator }) => locator)).toEqual(
      expect.arrayContaining([formatLocator({ ...TG, chat: "5", message: "1" })]),
    )
    expect(inside.items.map(({ id }) => id)).not.toContain("<one@example.com>")
    expect(inside.skipped).toEqual([
      expect.objectContaining({ source: "email", code: "validation_error", reason: expect.stringContaining("oadma*") }),
    ])
  })

  it("reads title: and sender: as one concept in mail and chats, and field:* as having a value", async () => {
    const { store } = await seeded()
    const TG: AccountKey = { provider: "tg", account: "1" }
    await store.chats.saveChats(TG, [
      { id: "5", title: "Проект Альфа", kind: "group", unreadCount: 0, lastMessageAt: null, participantsCount: null },
      { id: "6", title: "Lunch club", kind: "group", unreadCount: 0, lastMessageAt: null, participantsCount: 4 },
    ])
    const message = (id: string, chatId: string, text: string) => ({
      id,
      chatId,
      senderId: "9",
      senderName: "Carol Example",
      timestamp: new Date(at(3)).toISOString(),
      editedAt: null,
      text,
      outgoing: false,
      attachments: [],
      replyTo: null,
      forwardedFrom: null,
      reactions: null,
    })
    await store.messages.saveMessages(TG, "5", [message("1", "5", "the roadmap call")], { via: "history" })
    await store.messages.saveMessages(TG, "6", [message("2", "6", "menu of the day")], { via: "history" })
    const chat = async (text: string) =>
      (await searchStore(store, TG, { text, limit: 10 })).items.map(({ id }) => id).sort()
    expect(await chat("title:альфа")).toEqual(["1"])
    expect(await chat('title:"lunch club"')).toEqual(["2"])
    expect(await found(store, "title:lunch")).toEqual(["<three@example.com>"])
    expect(await chat("sender:Carol")).toEqual(["1", "2"])
    expect(await found(store, "sender:Bob")).toEqual(["<two@example.com>"])
    expect(await chat("participants_count:* AND title:*")).toEqual(["2"])
    expect(await chat("_exists_:from AND chat:*")).toEqual(["1", "2"])
    expect((await found(store, "_exists_:cc")).length).toBe(0)
    expect(await found(store, "subject:* AND roadmap")).toEqual(["<one@example.com>"])
    await expect(chat("author:carol")).rejects.toThrow("author: is a notes field — search notes reads it; who wrote")
    for (const query of ["site:x", "lang:ru", "keyword:x", "source:file"]) {
      const refused = `${query.split(":")[0]}: is a notes field — search notes reads it`
      await expect(chat(query)).rejects.toThrow(refused)
      await expect(found(store, query)).rejects.toThrow(refused)
    }
    await expect(chat("text:*")).rejects.toThrow("write has:text")
    await expect(chat("kind:*")).rejects.toThrow("kind:* asks whether kind has a value")
  })

  it("puts their mail in a person's context", async () => {
    const { store } = await seeded()
    const context = await personContext(store, MAIL, "bob@example.com")
    expect(context.recent.direct.map(({ id }) => id)).toEqual(["<two@example.com>"])
    expect(context.last.fromThem).toMatchObject({
      id: "<two@example.com>",
      chatTitle: "Quarterly planning",
      locator: formatLocator({ ...MAIL, chat: "thread-1", message: "<two@example.com>" }),
    })
    expect(context.recent.groups).toEqual([])
  })
})

describe("mail by meaning", () => {
  const MODEL = "test:model:2"
  const unit = (x: number, y: number) => new Float32Array([x, y])

  it("hands out each email and attachment piece once and answers nearest conversations with email threads", async () => {
    const { store, accountId } = await seeded()
    const chunks = await store.mail.chunksToEmbed(MODEL, { limit: 10 })
    expect(chunks.length).toBe(4)
    await store.vectors.saveVectors(
      MODEL,
      2,
      chunks.map(({ hash, text }) => ({
        hash,
        vector: text.includes("Lunch")
          ? unit(0, 1)
          : text.includes("Invoice")
            ? unit(-1, 0)
            : text.includes("Budget")
              ? unit(0.6, 0.8)
              : unit(1, 0),
      })),
    )
    expect(await store.mail.chunksToEmbed(MODEL, { limit: 10 })).toEqual([])

    const [best] = await store.vectors.nearestConversations(MAIL, { model: MODEL, query: unit(0, 1), limit: 2 })
    expect(best).toMatchObject({
      summary: { chatId: "thread-2", firstMessageId: "<three@example.com>", messageCount: 1 },
      chunk: { firstMessageId: "<three@example.com>", lastMessageId: "<three@example.com>" },
      score: 1,
    })
    const [byFile] = await store.vectors.nearestConversations(MAIL, { model: MODEL, query: unit(-1, 0), limit: 1 })
    expect(byFile).toMatchObject({ chunk: { firstMessageId: "<two@example.com>" }, score: 1 })

    const inThread = await store.vectors.nearestConversations(MAIL, {
      model: MODEL,
      query: unit(0, 1),
      limit: 5,
      chatId: "thread-1",
    })
    expect(inThread.map(({ chunk }) => chunk.firstMessageId)).toEqual(["<two@example.com>", "<one@example.com>"])

    await store.mail.markDeleted(accountId, ["<three@example.com>"], at(30))
    const after = await store.vectors.nearestConversations(MAIL, { model: MODEL, query: unit(0, 1), limit: 5 })
    expect(after.map(({ chunk }) => chunk.firstMessageId)).not.toContain("<three@example.com>")
  })

  it("embeds only the reply's own piece when it arrives, without the quote it repeats", async () => {
    const { store, accountId } = await seeded()
    const long = (n: number) => `Point ${n}: ${"the venue needs a bigger room for the team ".repeat(6)}`
    const first = Array.from({ length: 8 }, (_, n) => long(n)).join("\n\n")
    const reply = (id: string, day: number, text: string) =>
      email(id, { subject: "Re: Offsite", sentAt: at(day), receivedAt: at(day), bodyText: text })
    await store.mail.saveThread({
      accountId,
      externalId: "thread-3",
      now: at(11),
      emails: [
        email("<four@example.com>", { subject: "Offsite", sentAt: at(11), receivedAt: at(11), bodyText: first }),
      ],
    })
    const before = await store.mail.chunksToEmbed(MODEL, { limit: 20 })
    expect(before.length).toBeGreaterThan(4)
    await store.vectors.saveVectors(
      MODEL,
      2,
      before.map(({ hash }) => ({ hash, vector: unit(1, 0) })),
    )

    const quoted = first
      .split("\n")
      .map((line) => `> ${line}`)
      .join("\n")
    await store.mail.saveThread({
      accountId,
      externalId: "thread-3",
      now: at(12),
      emails: [reply("<five@example.com>", 12, `Booked Hall B.\n\nOn Sunday, Alice Example wrote:\n${quoted}`)],
    })
    const added = await store.mail.chunksToEmbed(MODEL, { limit: 20 })
    expect(added).toHaveLength(1)
    expect(added[0]?.text).toContain("Booked Hall B.")
    expect(added[0]?.text).not.toContain("> Point")
  })

  it("finds an email by words in search conversations, as its thread", async () => {
    const { store } = await seeded()
    const cache = mkdtempSync(join(tmpdir(), "no-models-"))
    const env = { WIRECAT_STATE_DIR: cache, XDG_CACHE_HOME: cache }
    const embeddings = embeddingsService(storeOnlyDeps(store, MAIL, { app: { command: "memo" } as never, env }))
    const { hits, meaning } = await embeddings.search("kitchen", { limit: 5 })
    expect(meaning).toBe("unavailable")
    expect(hits.map(({ summary, chunk, locator }) => [summary.chatId, chunk.firstMessageId, locator])).toEqual([
      ["thread-2", "<three@example.com>", formatLocator({ ...MAIL, chat: "thread-2", message: "<three@example.com>" })],
    ])
  })
})

describe("mergeMail", () => {
  const hit = (id: string, score: number | null, minute: number, exact?: boolean): ScoredHit =>
    ({
      id,
      chatId: "1",
      locator: `msg:x/1/${id}`,
      timestamp: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(),
      score,
      ...(exact === undefined ? {} : { exact }),
    }) as ScoredHit
  const ids = (page: { items: ScoredHit[] }) => page.items.map(({ id }) => id)

  it("orders two indexes by each hit's place in its own list, never by their raw scores", () => {
    const messages = { items: [hit("m1", 2, 1), hit("m2", 1, 2)], hasMore: false }
    const mail = { items: [hit("e1", 90, 3), hit("e2", 80, 4), hit("e3", 70, 5)], hasMore: false }

    expect(ids(mergeMail(messages, mail, 10))).toEqual(["e1", "m1", "e2", "m2", "e3"])
  })

  it("keeps exact hits first, an unranked transcript hit at its list's place, and time with nothing ranked", () => {
    const messages = {
      items: [hit("m1", 5, 1, true), hit("voice", null, 1, false), hit("plain", null, 9, false)],
      hasMore: false,
    }
    const mail = { items: [hit("e1", 50, 3, false), hit("e2", null, 5, false)], hasMore: false }

    expect(ids(mergeMail(messages, mail, 10))).toEqual(["m1", "e1", "e2", "voice", "plain"])
    const unranked = { items: [hit("m1", null, 1), hit("m2", null, 6)], hasMore: false }
    expect(ids(mergeMail(unranked, { items: [hit("e1", null, 4)], hasMore: false }, 10))).toEqual(["m2", "e1", "m1"])
    expect(ids(mergeMail(messages, mail, 10, true))).toEqual(["plain", "e2", "e1", "m1", "voice"])
  })
})
