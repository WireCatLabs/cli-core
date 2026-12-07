import { describe, expect, it } from "vitest"
import type { SearchAllItem, SearchAllRecordItem } from "./search-all.js"
import { oneList } from "./search-all-rank.js"

const hit = (
  kind: SearchAllRecordItem["kind"],
  ref: string,
  extra: Partial<SearchAllRecordItem> = {},
): SearchAllRecordItem => ({
  kind,
  ref,
  provider: "synthetic",
  account: "1",
  title: null,
  timestamp: "2026-01-01T09:00:00.000Z",
  text: ref,
  foundBy: ["meaning"],
  ...extra,
})

const listOf = (kind: SearchAllRecordItem["kind"], scores: number[], cosines: Map<string, number>) =>
  scores.map((score, n) => {
    const item = hit(kind, `${kind}:${n}`)
    cosines.set(item.ref, score)
    return item
  })

const refs = (items: SearchAllItem[]) => items.map(({ ref }) => ref)

describe("search all's first page across kinds", () => {
  it("**gives one kind three of ten lines** while another kind has hits near enough", () => {
    const cosines = new Map<string, number>()
    const documents = listOf("document", [0.8, 0.79, 0.78, 0.77, 0.76, 0.75, 0.74], cosines)
    const mail = listOf("mail", [0.72, 0.71, 0.7, 0.69, 0.68], cosines)

    const page = oneList([documents, mail], cosines).slice(0, 10)

    expect(page.filter(({ kind }) => kind === "document")).toHaveLength(5)
    expect(refs(page).slice(0, 5)).toEqual(["document:0", "mail:0", "document:1", "document:2", "mail:1"])
    expect(page.filter(({ kind }) => kind === "mail")).toHaveLength(5)
  })

  it("lets one kind fill the page when no other kind comes near", () => {
    const cosines = new Map<string, number>()
    const documents = listOf("document", [0.8, 0.79, 0.78, 0.77, 0.76, 0.75], cosines)
    const events = listOf("event", [0.5], cosines)

    const page = oneList([documents, events], cosines)

    expect(refs(page)).toEqual([...documents.map(({ ref }) => ref), "event:0"])
  })

  it("**keeps a hit only words found under a hit words and meaning found above it**, with every word", () => {
    const cosines = new Map<string, number>([
      ["document:0", 0.5],
      ["document:1", 0.39],
      ["document:2", 0.41],
    ])
    const top = hit("document", "document:0")
    const version = hit("document", "document:1", { foundBy: ["words", "meaning"] })
    const other = hit("document", "document:2")
    const stem = hit("document", "document:3", { foundBy: ["words"] })

    expect(refs(oneList([[top, version, other, stem]], cosines, true))).toEqual([
      "document:0",
      "document:1",
      "document:3",
      "document:2",
    ])
  })

  it("still lifts an exact phrase only words found over hits only meaning found", () => {
    const cosines = new Map<string, number>([
      ["meeting:0", 0.4],
      ["meeting:1", 0.36],
    ])
    const lane = [hit("document", "meeting:0"), hit("document", "meeting:1")]
    const phrase = hit("document", "meeting:2", { foundBy: ["words"] })

    expect(refs(oneList([[...lane, phrase]], cosines, true))).toEqual(["meeting:0", "meeting:2", "meeting:1"])
  })

  it("**keeps a source's own order at its head**: its best leads its own hits that meaning scored higher", () => {
    const cosines = new Map<string, number>([
      ["message:0", 0.5],
      ["message:1", 0.75],
    ])
    const words = hit("message", "message:0", { foundBy: ["words", "meaning"] })
    const meaning = hit("message", "message:1")

    expect(refs(oneList([[words, meaning]], cosines, true))).toEqual(["message:0", "message:1"])
  })

  it("**does not lead with a source's best hit far under the best cosine**", () => {
    const cosines = new Map<string, number>()
    const documents = listOf("document", [0.8, 0.79], cosines)
    const payments = listOf("transaction", [0.55], cosines)

    expect(refs(oneList([documents, payments], cosines))).toEqual(["document:0", "document:1", "transaction:0"])
  })

  it("still leads with a words-only source's best, which has no cosine to compare", () => {
    const cosines = new Map<string, number>()
    const documents = listOf("document", [0.8, 0.79], cosines)
    const deals = [hit("deal", "deal:1", { foundBy: ["words"] })]

    expect(
      refs(oneList([documents, deals], cosines))
        .slice(0, 2)
        .sort(),
    ).toEqual(["deal:1", "document:0"])
  })

  it("leaves hits with no cosine where they are: there is no distance to weigh them by", () => {
    const cosines = new Map<string, number>()
    const documents = listOf("document", [0.8, 0.79, 0.78, 0.77, 0.76], cosines)
    const deals = [1, 2, 3, 4, 5].map((n) => hit("deal", `deal:${n}`, { foundBy: ["words"] }))

    expect(refs(oneList([documents, deals], cosines))).toEqual([
      "document:0",
      "deal:1",
      ...documents.slice(1).map(({ ref }) => ref),
      ...deals.slice(1).map(({ ref }) => ref),
    ])
  })

  it("**never holds back a hit for hits that show fewer of the asked words**, past its kind's share", () => {
    const cosines = new Map<string, number>()
    const messages = listOf("message", [0.58, 0.57, 0.56, 0.5], cosines).map((item) => ({
      ...item,
      text: "the camp credit is on it",
    }))
    const payments = listOf("transaction", [0.48, 0.47, 0.47, 0.46, 0.46, 0.45, 0.45], cosines).map((item) => ({
      ...item,
      text: `Your payment to Sunnyside Holiday Camps is due. ${"Use your family account. ".repeat(4)}A credit applies.`,
    }))

    expect(refs(oneList([messages, payments], cosines, false, "camp credit")).indexOf("message:3")).toBe(4)
    expect(refs(oneList([messages, payments], cosines)).indexOf("message:3")).toBe(10)
  })

  it("leaves the hits past the head in their merged order, words or not", () => {
    const cosines = new Map<string, number>()
    const documents = listOf(
      "document",
      Array.from({ length: 40 }, (_, n) => 0.8 - n / 1000),
      cosines,
    ).map((item, n) => (n >= 30 ? { ...item, text: "the camp credit" } : item))

    expect(refs(oneList([documents], cosines, false, "camp credit")).slice(30)).toEqual(
      documents.slice(30).map(({ ref }) => ref),
    )
  })

  it("**gives one sender's mails under one subject two of ten lines** while other hits are near", () => {
    const cosines = new Map<string, number>()
    const summary = (n: number) =>
      hit("mail", `mail:${n}`, {
        title: "Your payment summary",
        email: { from: { address: "Billing@Camp.example" } } as SearchAllRecordItem["email"],
      })
    const mails = [0, 1, 2, 3].map(summary)
    for (const [n, mail] of mails.entries()) cosines.set(mail.ref, 0.7 - n / 100)
    const notes = listOf("note", [0.62, 0.61], cosines)

    expect(refs(oneList([mails, notes], cosines))).toEqual(["mail:0", "note:0", "mail:1", "note:1", "mail:2", "mail:3"])
  })

  it("counts one meeting's passages as one thing", () => {
    const cosines = new Map<string, number>([["meeting:1/1", 0.8]])
    const passages: SearchAllItem[] = [0, 1, 2, 3, 4].map((n) => ({
      ...hit("document", "meeting:1/1"),
      kind: "meeting",
      scope: "transcript",
      id: n,
      meetingId: 1,
      url: undefined,
    })) as unknown as SearchAllItem[]
    const mail = listOf("mail", [0.75], cosines)

    expect(refs(oneList([passages, mail], cosines)).slice(0, 5)).toEqual([
      "meeting:1/1",
      "mail:0",
      "meeting:1/1",
      "meeting:1/1",
      "meeting:1/1",
    ])
  })
})
