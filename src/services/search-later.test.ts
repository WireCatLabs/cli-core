import { describe, expect, it } from "vitest"
import type { LaterIndex, LaterRow } from "../store/store.js"
import { laterTerms, withLater } from "./search-later.js"

const DAY = 86_400_000
const START = Date.UTC(2025, 4, 28, 12)

const message = (id: string, days: number, text: string, chat = 1): LaterRow => ({
  ref: `msg:telegram/1/${chat}/${id}`,
  kind: "message",
  at: START + days * DAY,
  text,
  chat,
})
const document = (id: number, days: number, text: string): LaterRow => ({
  ref: `document:${id}`,
  kind: "document",
  at: START + days * DAY,
  text,
})

/** The rule's view of a store: every record in memory, words counted as the words index would. */
const fakeIndex = (rows: LaterRow[]): LaterIndex => {
  const after = (asked: { after: number; until: number }) =>
    rows.filter((row) => row.at > asked.after && row.at <= asked.until).sort((a, b) => a.at - b.at)
  return {
    anchors: async (refs) => new Map(rows.filter((row) => refs.includes(row.ref)).map((row) => [row.ref, row])),
    docs: async (words) =>
      new Map(words.map((word) => [word, rows.filter((row) => laterTerms(row.text).has(word)).length])),
    newer: async (asked) =>
      after(asked)
        .filter((row) => [...laterTerms(row.text)].some((term) => asked.terms.includes(term)))
        .slice(0, asked.limit),
    nextInChat: async (asked) =>
      after(asked)
        .filter((row) => row.chat === asked.chat)
        .slice(0, asked.limit),
    senders: async (asked) =>
      new Set(
        rows
          .filter((row) => row.chat === asked.chat && row.at <= asked.until)
          .sort((a, b) => b.at - a.at)
          .slice(0, asked.limit)
          .flatMap((row) => row.said?.sender ?? []),
      ).size,
    newestOfSame: async (asked) =>
      after(asked)
        .filter((row) =>
          asked.thread !== undefined
            ? row.thread === asked.thread
            : row.title?.toLowerCase() === asked.title?.toLowerCase(),
        )
        .at(-1),
  }
}

const titled = (id: number, days: number, title: string, text: string): LaterRow => ({
  ...document(id, days, text),
  title,
})

const hit = (row: LaterRow) => ({ ref: row.ref, kind: row.kind })
const NOW = START + 365 * DAY
const busy = Array.from({ length: 5 }, (_, n) => document(100 + n, -50 - n, "Dinner record created at the canteen"))

describe("search all --later", () => {
  it("puts the cancellation under the booking it replaces", async () => {
    const booked = message("1", 0, "Booked a window table at Wenheyou for our anniversary on June 8, 7 pm.")
    const other = message("2", 1, "Running late, start without me", 2)
    const cancelled = message("3", 6, "Cancelled Wenheyou, they can't give us the window. Booked the rooftop instead.")
    const [first] = await withLater(fakeIndex([booked, other, cancelled, ...busy]), [hit(booked)], NOW)
    expect(first?.later).toEqual([
      {
        ref: cancelled.ref,
        kind: "message",
        timestamp: new Date(cancelled.at).toISOString(),
        excerpt: cancelled.text,
      },
    ])
  })

  it("takes the next message in the chat even when it shares no word", async () => {
    const asked = message("1", 0, "Next Saturday at 10, the main gate of the university?")
    const answer = message("2", 1, "Sure, see you there")
    const [first] = await withLater(fakeIndex([asked, answer]), [hit(asked)], NOW)
    expect(first?.later?.map(({ ref }) => ref)).toEqual([answer.ref])
  })

  it("takes at most one message of the chat that shares no rare term", async () => {
    const asked = message("1", 0, "Lunch at Xiangyu on Friday?")
    const rows = [asked, message("2", 1, "ok"), message("3", 2, "sounds good")]
    const [first] = await withLater(fakeIndex(rows), [hit(asked)], NOW)
    expect(first?.later).toHaveLength(1)
  })

  it("leaves out common words, records past 30 days or past now, and records already on the page", async () => {
    const booked = document(1, 0, "Dentist appointment at Meiya clinic, room 402")
    const common = document(2, 1, "Dinner record created")
    const late = document(3, 31, "Meiya clinic moved the appointment")
    const onPage = document(4, 2, "Meiya clinic confirmed")
    const future = document(5, 3, "Meiya reminder")
    const rows = [booked, common, late, onPage, future, ...busy]
    const [first] = await withLater(fakeIndex(rows), [hit(booked), hit(onPage)], START + 2.5 * DAY)
    expect(first?.later).toBeUndefined()
  })

  it("gives at most two, only to the first five hits, and none to a meeting", async () => {
    const rows = Array.from({ length: 6 }, (_, n) => document(n + 1, n * 40, `Parking space B${n}17 assigned`))
    const later = rows.map((_, n) => document(50 + n * 3, n * 40 + 1, `B${n}17 swapped`))
    const meeting = { ref: "meeting:1/2", kind: "meeting" }
    const items = [meeting, ...rows.map(hit)]
    const found = await withLater(fakeIndex([...rows, ...later]), items, NOW)
    expect(found[0]).toEqual(meeting)
    expect(found.slice(1, 5).every((item) => "later" in item && item.later?.length === 1)).toBe(true)
    expect(found[5]).not.toHaveProperty("later")
  })

  it("stops at two later records", async () => {
    const booked = document(1, 0, "Trail race Yuelu with Yunfei")
    const again = ["Yunfei, Yuelu", "Trail race tomorrow", "Yunfei trail"].map((text, n) =>
      document(2 + n, 1 + n, text),
    )
    const [first] = await withLater(fakeIndex([booked, ...again, ...busy]), [hit(booked)], NOW)
    expect(first?.later?.map(({ ref }) => ref)).toEqual(["document:2", "document:3"])
  })

  it("needs two shared terms when the one shared is held by three records", async () => {
    const booked = document(1, 0, "Lunch at Xiangyu tomorrow")
    const rows = [booked, document(2, 1, "Xiangyu was closed"), document(3, 2, "Xiangyu again"), ...busy]
    const [first] = await withLater(fakeIndex(rows), [hit(booked)], NOW)
    expect(first?.later).toBeUndefined()
  })

  it("**puts the newest document under the same title** under an older copy, past 30 days, before rare-term ones", async () => {
    const first = titled(1, 0, "Rent and deposit notes", "Rent is due on the 13th. Deposit held by Fernley.")
    const echoes = ["Fernley again", "Fernley deposit"].map((text, n) => document(2 + n, 1 + n, text))
    const middle = titled(4, 60, "Rent and deposit notes", "Rent is due on the 12th.")
    const newest = titled(5, 120, "Rent and deposit notes", "Rent is due on the 11th from April.")
    const [hit1] = await withLater(fakeIndex([first, ...echoes, middle, newest]), [hit(first)], NOW)
    expect(hit1?.later?.map(({ ref }) => ref)).toEqual(["document:3", "document:5"])
  })

  it("leaves a short title alone: «Notes» names many documents, not one kept in versions", async () => {
    const first = titled(1, 0, "Notes", "Parking at gate 4")
    const [hit1] = await withLater(fakeIndex([first, titled(2, 90, "Notes", "Groceries")]), [hit(first)], NOW)
    expect(hit1?.later).toBeUndefined()
  })

  describe("the next message of a group or a channel", () => {
    const said = (row: LaterRow, sender: string, more: Partial<NonNullable<LaterRow["said"]>> = {}): LaterRow => ({
      ...row,
      said: { message: row.ref.split("/").at(-1) ?? "", sender, own: false, chat: "group", members: 48_000, ...more },
    })
    const post = said(message("1", 0, "Looking for a designer for a landing page"), "ana")
    const under = async (next: LaterRow) =>
      (await withLater(fakeIndex([post, next]), [hit(post)], NOW))[0]?.later?.map(({ ref }) => ref)

    it("leaves out someone else's post that only follows the hit", async () => {
      expect(
        await under(said(message("2", 0.01, "Websites on Tilda from 15,000, see my profile"), "bob")),
      ).toBeUndefined()
    })

    it("keeps a reply to the hit, the hit's sender going on, and the owner's message", async () => {
      const reply = said(message("2", 0.01, "Sent you my portfolio"), "bob", { replyTo: "1" })
      const goesOn = said(message("2", 0.01, "Budget is 500, two weeks"), "ana")
      const owner = said(message("2", 0.01, "I can do it"), "me", { own: true })
      for (const next of [reply, goesOn, owner]) expect(await under(next)).toEqual([next.ref])
    })

    it("keeps any next message of a private chat or a small group, and one the store says nothing about", async () => {
      const dialog = said(message("2", 0.01, "ok"), "bob", { chat: "private", members: undefined })
      const family = said(message("2", 0.01, "ok"), "bob", { members: 4 })
      const unknown = message("2", 0.01, "ok")
      for (const next of [dialog, family, unknown]) expect(await under(next)).toEqual([next.ref])
    })

    it("leaves out a channel's next post from another sender", async () => {
      expect(await under(said(message("2", 0.01, "ok"), "bob", { chat: "other", members: undefined }))).toBeUndefined()
    })
  })

  describe("what answers a hit in its chat", () => {
    const MINUTE = 60_000 / DAY
    const dialog = (row: LaterRow, more: Partial<NonNullable<LaterRow["said"]>> = {}): LaterRow => ({
      ...row,
      said: { message: row.ref.split("/").at(-1) ?? "", sender: "bob", own: false, chat: "private", ...more },
    })
    const question = dialog(message("1", 0, "How many months a year may we stay abroad?"))
    const aside = dialog(message("2", 3 * MINUTE, "One sec"))
    const settled = dialog(message("3", 40 * MINUTE, "Ten months over five years"), { replyTo: "1" })
    const thanks = dialog(message("4", 41 * MINUTE, "Thanks!"))

    it("puts the hit's reply first, then the rest of its exchange, though they share no word with it", async () => {
      const [first] = await withLater(fakeIndex([question, aside, settled, thanks]), [hit(question)], NOW)
      expect(first?.later?.map(({ ref }) => ref)).toEqual([aside.ref, settled.ref])
    })

    it("gives a hit past the first five one record: its reply", async () => {
      const head = Array.from({ length: 5 }, (_, n) => document(200 + n, -10, `Other record ${n}`))
      const page = await withLater(fakeIndex([...head, question, aside, settled]), [...head, question].map(hit), NOW)
      expect(page[5]?.later?.map(({ ref }) => ref)).toEqual([settled.ref])
    })

    it("does not repeat past the first five a record already shown on the page", async () => {
      const head = Array.from({ length: 4 }, (_, n) => document(200 + n, -10, `Other record ${n}`))
      const items = [...head, question, { ...question, ref: "msg:telegram/1/1/9" }]
      // Five minutes before the reply: the reply is also the next message of this hit's exchange.
      const again = { ...question, ref: "msg:telegram/1/1/9", at: settled.at - 5 * MINUTE }
      const page = await withLater(fakeIndex([...head, question, again, settled]), items.map(hit), NOW)
      expect(page[4]?.later?.map(({ ref }) => ref)).toContain(settled.ref)
      expect(page[5]?.later).toBeUndefined()
    })
  })

  it("checks only the 20 rarest terms of a hit", async () => {
    const words = Array.from({ length: 25 }, (_, n) => `w${String(n).padStart(2, "0")}x`)
    const long = document(1, 0, words.join(", "))
    const echo = document(2, 1, "w24x")
    const [first] = await withLater(fakeIndex([long, echo]), [hit(long)], NOW)
    expect(first?.later).toBeUndefined()
  })
})

describe("laterTerms", () => {
  it("keeps words of 4+ letters or with digits, not stop words, months, days or years", () => {
    expect(laterTerms("Booked the rooftop at Huayuan Hotel on June 8, 2025, room 7B")).toEqual(
      new Set(["booked", "rooftop", "huayuan", "hotel", "room", "7b"]),
    )
  })
})
