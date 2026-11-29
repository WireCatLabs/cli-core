import * as v from "valibot"
import { describe, expect, it } from "vitest"
import { answerSchema, itemOf, listOf, sealed } from "./cli/envelope.js"
import { ENTITIES } from "./entities/index.js"
import { agentView, atDetail } from "./output-detail.js"
import { excerpt } from "./services/excerpt.js"
import { asAgentSees } from "./testing/agent-view.js"

const hit = {
  locator: "msg:telegram/1/7/1",
  chatTitle: "Book club",
  timestamp: "2026-01-01T10:00:00.000Z",
  senderName: "Alice Example",
  text: "Which chapter next?",
  editedAt: null,
  replyTo: null,
  reactions: null,
  providerMetadata: { topic: 3 },
}

describe("atDetail", () => {
  it("keeps a message's text when it has no excerpt, and drops only the empty messenger fields", () => {
    expect(atDetail({ items: [hit], hasMore: false })).toEqual({
      items: [
        {
          locator: hit.locator,
          chatTitle: "Book club",
          timestamp: hit.timestamp,
          senderName: "Alice Example",
          text: "Which chapter next?",
          providerMetadata: { topic: 3 },
        },
      ],
      hasMore: false,
    })
  })

  it("cuts a messenger search hit, written in snake_case with a ref, to its brief fields", () => {
    const found = {
      ref: "msg:telegram/1/7/1",
      chat_title: "Book club",
      timestamp: "2026-01-01T10:00:00.000Z",
      sender_name: "Alice Example",
      sender_is_me: false,
      excerpt: "Which chapter next?",
      matched_in: "text",
      score: 2.5,
      found_in: "archive",
    }
    expect(atDetail({ items: [found] }, "brief")).toEqual({
      items: [
        {
          ref: found.ref,
          chat_title: "Book club",
          timestamp: found.timestamp,
          sender_name: "Alice Example",
          excerpt: "Which chapter next?",
          score: 2.5,
        },
      ],
    })
    expect(atDetail({ items: [found] })).toEqual({ items: [found] })
  })

  it("leaves a result with no found messages, and full, unchanged", () => {
    const chats = { items: [{ id: "7", title: "Book club" }] }
    expect(atDetail(chats, "brief")).toEqual(chats)
    expect(atDetail([hit], "full")).toEqual([hit])
  })
})

describe("excerpt", () => {
  it("shows the stretch around the first query word, marked where it was cut", () => {
    const text = `${"filler words here. ".repeat(30)}The budget was approved on Friday. ${"more. ".repeat(40)}`
    const shown = excerpt(text, "subject:offsite budget", 80)
    expect(shown).toContain("budget was approved")
    expect(shown.startsWith("…") && shown.endsWith("…")).toBe(true)
    expect(shown.length).toBeLessThanOrEqual(82)
  })

  it("is the whole text when it is short, on one line", () => {
    expect(excerpt("Line one\n\nline two", "nothing")).toBe("Line one line two")
  })
})

const own = { provider: "max", account: "7" }

const chatMessage = (id: string, chat = "1001") => ({
  ref: `msg:max/7/${chat}/${id}`,
  id,
  provider: "max",
  account: "7",
  chat_id: chat,
  chat_title: "Ivan Example",
  sender_id: "42",
  sender_name: "Ivan Example",
  sender_is_me: false,
  timestamp: "2026-11-20T10:15:00.000Z",
  edited_at: null,
  text: "",
  outgoing: false,
  attachments: [],
  reply_to: null,
  forwarded_from: null,
})

describe("agentView", () => {
  it("leaves out what has no value, and keeps 0, an empty text and a tri-state false", () => {
    const item = {
      ...chatMessage("1"),
      outgoing: false,
      reactions: { counts: [], mine: null, total: 0 },
      email: { subject: null, to: [], read: false, flagged: null, bulk: false, new_sender: false },
    }
    expect(agentView({ item }).item).toEqual({
      ref: "msg:max/7/1001/1",
      id: "1",
      provider: "max",
      account: "7",
      chat_id: "1001",
      chat_title: "Ivan Example",
      sender_id: "42",
      sender_name: "Ivan Example",
      timestamp: "2026-11-20T10:15:00.000Z",
      text: "",
      outgoing: false,
      reactions: { total: 0 },
      email: { read: false },
    })
  })

  it("leans nested records, keeps every element of a list, and keeps a true flag", () => {
    const item = {
      ...chatMessage("2"),
      sender_is_me: true,
      reply_to: { id: "1", sender_id: null, text: "hi", attachments: [], outgoing: null },
      attachments: [
        { kind: "photo", name: null },
        { kind: "file", name: "a.pdf" },
      ],
    }
    expect(agentView({ items: [item] }, own).items[0]).toMatchObject({
      sender_is_me: true,
      reply_to: { id: "1", text: "hi" },
      attachments: [{ kind: "photo" }, { kind: "file", name: "a.pdf" }],
    })
    expect(agentView({ items: [item] }, own).items[0]?.reply_to).toEqual({ id: "1", text: "hi" })
  })

  it("drops the provider and account only of a ref'd record from the server's own account", () => {
    const mine = chatMessage("1")
    const other = { ...chatMessage("2"), ref: "msg:telegram/9/5/2", provider: "telegram", account: "9" }
    const status = { provider: "max", account: "7", signed_in: true }
    const [first, second] = agentView({ items: [mine, other] }, own).items
    expect(first).not.toHaveProperty("provider")
    expect(first).not.toHaveProperty("account")
    expect(second).toMatchObject({ provider: "telegram", account: "9" })
    expect(agentView({ item: status }, own).item).toEqual(status)
    expect(agentView({ items: [mine] }).items[0]).toMatchObject({ provider: "max", account: "7" })
  })

  it("keeps chat_id and chat_title in each item, one chat or many: the envelope has no place above the items", () => {
    const items = agentView({ items: [chatMessage("1"), chatMessage("2", "1002")] }, own).items
    expect(items.map(({ chat_id, chat_title }) => [chat_id, chat_title])).toEqual([
      ["1001", "Ivan Example"],
      ["1002", "Ivan Example"],
    ])
  })

  it("never touches page, next or meta, and still answers in the declared envelope", () => {
    const list = sealed(
      listOf("messages list", {
        items: [chatMessage("1"), chatMessage("2")],
        limit: 20,
        has_more: true,
        cursor: "c1",
        args: { chat: "1001" },
      }),
    )
    const lean = agentView(list, own)
    expect(lean.page).toEqual(list.page)
    expect(lean.next).toEqual(list.next)
    expect(lean.meta).toEqual(list.meta)
    expect(list.next?.[0]).toMatchObject({ kind: "command", step: "page.next", safe_to_auto_execute: false })
    expect(v.safeParse(answerSchema(), lean).success).toBe(true)
    for (const item of lean.items) expect(v.safeParse(asAgentSees(ENTITIES.message), item).success).toBe(true)
    const one = agentView(sealed(itemOf(chatMessage("1"))), own)
    expect(v.safeParse(answerSchema(), one).success).toBe(true)
    expect(v.safeParse(asAgentSees(ENTITIES.message), one.item).success).toBe(true)
  })

  it("keeps the empty fields of a report, a check or a count, and an empty result list", () => {
    const doctor = { item: { version: "1.0.0", profiles: [], account: null, signed_in: false } }
    expect(agentView(doctor, own)).toEqual(doctor)
    const check = { item: { person: "Olga", registries: [] } }
    expect(agentView(check, own)).toEqual(check)
    const batches = { item: { batch: null } }
    expect(agentView(batches, own)).toEqual(batches)
    const agenda = { item: { tasks: [] } }
    expect(agentView(agenda, own)).toEqual(agenda)
    expect(agentView({ items: [], page: { mode: "page", limit: 20, has_more: false } }).items).toEqual([])
    expect(agentView({ items: [{ chat_id: "7", tracked_at: null }] }).items).toEqual([
      { chat_id: "7", tracked_at: null },
    ])
  })

  it("leans an entity record a report holds, and leaves the report's own fields", () => {
    const item = { stored: 2, last: null, message: chatMessage("1") }
    expect(agentView({ item }, own).item).toMatchObject({ stored: 2, last: null, message: { ref: "msg:max/7/1001/1" } })
    expect(agentView({ item }, own).item.message).not.toHaveProperty("edited_at")
  })

  it("leaves a value that is not an answer as it is", () => {
    expect(agentView("text")).toBe("text")
    expect(agentView({ dry_run: true, would: null })).toEqual({ dry_run: true, would: null })
  })
})
