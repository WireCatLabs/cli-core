import { describe, expect, it } from "vitest"
import type { SearchAllItem, SearchAllRecordItem } from "./search-all.js"
import { newerFirst } from "./search-all-newer.js"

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

const refs = (items: SearchAllItem[]) => items.map(({ ref }) => ref)

describe("search all's copies of one thing", () => {
  it("**puts the newest copy of a titled document first** in the places the copies hold", () => {
    const at = (day: number) => `2026-0${day}-01T09:00:00.000Z`
    const items = [
      hit("document", "document:369", { title: "Support team summer away day", timestamp: at(7) }),
      hit("mail", "mail:1"),
      hit("document", "document:373", { title: "Support team summer away day", timestamp: at(8) }),
      hit("document", "document:372", { title: "support team  summer away day", timestamp: at(6) }),
    ]

    expect(refs(newerFirst(items))).toEqual(["document:373", "mail:1", "document:369", "document:372"])
  })

  it("leaves a short title alone and orders a mail thread newest first", () => {
    const items = [
      hit("note", "note:1", { title: "Notes", timestamp: "2026-01-01T00:00:00.000Z" }),
      hit("note", "note:2", { title: "Notes", timestamp: "2026-03-01T00:00:00.000Z" }),
      hit("mail", "mail:old", {
        timestamp: "2026-01-01T00:00:00.000Z",
        email: { thread: "chat:t1" } as SearchAllRecordItem["email"],
      }),
      hit("mail", "mail:new", {
        timestamp: "2026-02-01T00:00:00.000Z",
        email: { thread: "chat:t1" } as SearchAllRecordItem["email"],
      }),
    ]

    expect(refs(newerFirst(items))).toEqual(["note:1", "note:2", "mail:new", "mail:old"])
  })

  it("**keeps each copy on its page**: copies in different blocks of ten do not trade places", () => {
    const filler = Array.from({ length: 9 }, (_, n) => hit("mail", `mail:${n}`))
    const old = hit("document", "document:1", {
      title: "Rent and deposit notes",
      timestamp: "2026-01-01T00:00:00.000Z",
    })
    const recent = hit("document", "document:2", {
      title: "Rent and deposit notes",
      timestamp: "2026-05-01T00:00:00.000Z",
    })
    const items = [old, ...filler, recent]

    expect(refs(newerFirst(items))).toEqual(refs(items))
  })

  it("leaves events of one title alone: a recurring meeting is not one thing rewritten", () => {
    const items = [
      hit("event", "event:1", { title: "Weekly team sync call", timestamp: "2026-01-01T00:00:00.000Z" }),
      hit("event", "event:2", { title: "Weekly team sync call", timestamp: "2026-12-01T00:00:00.000Z" }),
    ]

    expect(refs(newerFirst(items))).toEqual(["event:1", "event:2"])
  })

  it("joins records that say the same words, across kinds", () => {
    const words = "the rent for the flat on Fernley Road is due on the eleventh of each month from April"
    const items = [
      hit("document", "document:1", { text: words, timestamp: "2026-01-01T00:00:00.000Z" }),
      hit("message", "msg:1", { text: `${words} onwards`, timestamp: "2026-04-01T00:00:00.000Z" }),
    ]

    expect(refs(newerFirst(items))).toEqual(["msg:1", "document:1"])
  })
})
