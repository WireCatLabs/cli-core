import { describe, expect, it } from "vitest"
import { compactText } from "../cli/compact.js"
import { allAnswer } from "../cli/messenger/search-answers.js"
import { eventBelow, type SearchAllFound, type SearchAllRecordItem } from "./search-all.js"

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
  foundBy: ["words", "meaning"],
  ...extra,
})

const page = Array.from({ length: 10 }, (_, n) => hit("document", `document:${n}`, { title: "Rota notes" }))

describe("an event beside a full page of search all", () => {
  it("**names the first event whose title holds two of the asked words** and that ranked below the page", () => {
    const events = [
      hit("event", "event:1", { title: "Dentist", foundBy: ["meaning"] }),
      hit("event", "event:2", { title: "Geoffrey's week with the children begins" }),
      hit("event", "event:3", { title: "Geoffrey's week again" }),
    ]

    expect(eventBelow(events, page, "when does Geoffrey's week with the kids start?")?.ref).toBe("event:2")
  })

  it("names none when the title holds one asked word, or the event is on the page already", () => {
    const one = [hit("event", "event:1", { title: "Geoffrey visits" })]
    const shown = hit("event", "event:2", { title: "Geoffrey's week begins" })

    expect(eventBelow(one, page, "Geoffrey week start")).toBeUndefined()
    expect(eventBelow([shown], [...page.slice(0, 9), shown], "Geoffrey week start")).toBeUndefined()
  })

  it("names none found by meaning alone", () => {
    const events = [hit("event", "event:1", { title: "Geoffrey's week begins", foundBy: ["meaning"] })]

    expect(eventBelow(events, page, "Geoffrey week start")).toBeUndefined()
  })

  it("**draws one `also:` line under the last hit** and keeps the page at its ten hits", () => {
    const found: SearchAllFound = {
      query: "Geoffrey week",
      items: page,
      hasMore: false,
      searched: ["notes", "events"],
      accounts: [],
      skipped: [],
      also: hit("event", "event:2", { title: "Geoffrey's week begins", timestamp: "2025-08-18T08:00:00.000Z" }),
    }
    const body = allAnswer("wcat search all", found, { limit: 10 })
    const text = compactText(
      body,
      {
        columns: [{ field: "ref" }, { field: "title" }],
        text: ["excerpt"],
        under: [
          { field: "later", row: { columns: [{ field: "ref" }], text: ["excerpt"] } },
          {
            field: "also",
            row: { columns: [{ field: "ref" }, { field: "timestamp", as: "time" }, { field: "title" }] },
          },
        ],
      },
      { timezone: "UTC" },
    )

    expect(body.items).toHaveLength(10)
    expect(body.items.filter((item) => item.also)).toHaveLength(1)
    expect(body.items.at(-1)?.also).toEqual([
      { ref: "event:2", kind: "event", timestamp: "2025-08-18T08:00:00.000Z", title: "Geoffrey's week begins" },
    ])
    expect(text.split("\n").filter((line) => line.startsWith("  also: "))).toEqual([
      "  also: event:2 · 2025-08-18 08:00 +00:00 · Geoffrey's week begins",
    ])
  })
})
