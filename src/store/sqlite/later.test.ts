import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { CacheDatabase } from "../driver.js"
import { openCache } from "../open.js"
import { openStore } from "../store.js"
import { laterIndexOver } from "./later.js"

const open: CacheDatabase[] = []
afterEach(() => {
  for (const db of open.splice(0)) db.close()
})

const DAY = 86_400_000
const START = Date.UTC(2026, 0, 1)

interface Doc {
  title: string | null
  day: number
  kind?: string
  deleted?: boolean
  inactive?: boolean
}

/** A store holding only these documents, in this order (ids from 1). */
const seeded = async (docs: Doc[]) => {
  const path = join(mkdtempSync(join(tmpdir(), "later-titles-")), "store.db")
  await (await openStore({ path })).close()
  const db = await openCache(path)
  open.push(db)
  db.prepare(
    "INSERT INTO accounts (provider, external_id, created_at, updated_at) VALUES ('folder', 'notes', 0, 0)",
  ).run()
  const insert = db.prepare(
    "INSERT INTO documents (account_id, external_id, kind, title, body, metadata, external_updated_at, deleted_at, " +
      "created_at, updated_at) VALUES (1, ?, ?, ?, ?, ?, ?, ?, 0, 0)",
  )
  for (const [n, doc] of docs.entries())
    insert.run(
      `doc-${n + 1}`,
      doc.kind ?? "file",
      doc.title,
      `body ${n + 1}`,
      doc.inactive ? JSON.stringify({ catalog: { active: 0 } }) : null,
      START + doc.day * DAY,
      doc.deleted ? START : null,
    )
  return laterIndexOver(db)
}

const newest = async (docs: Doc[], title: string, after = 0, until = 400) =>
  (await (await seeded(docs)).newestOfSame({ title, after: START + after * DAY, until: START + until * DAY }))?.ref

describe("newestOfSame by title on a store", () => {
  it("finds the newest document under the same title, in any case and spacing", async () => {
    const docs = [
      { title: "Quarterly sales plan", day: 1 },
      { title: "quarterly  SALES plan", day: 30 },
      { title: "Quarterly sales plan draft", day: 60 },
      { title: "QUARTERLY SALES PLAN", day: 20 },
    ]
    expect(await newest(docs, "Quarterly Sales Plan")).toBe("document:2")
  })

  it("skips deleted documents, folders and switched-off catalog entries", async () => {
    const docs = [
      { title: "Quarterly sales plan", day: 1 },
      { title: "Quarterly sales plan", day: 50, deleted: true },
      { title: "Quarterly sales plan", day: 40, kind: "folder" },
      { title: "Quarterly sales plan", day: 30, inactive: true },
      { title: "Quarterly sales plan", day: 10 },
    ]
    expect(await newest(docs, "quarterly sales plan")).toBe("document:5")
  })

  it("reads only the window: after the anchor, up to now", async () => {
    const docs = [
      { title: "Quarterly sales plan", day: 5 },
      { title: "Quarterly sales plan", day: 15 },
      { title: "Quarterly sales plan", day: 300 },
    ]
    expect(await newest(docs, "quarterly sales plan", 5, 100)).toBe("document:2")
    expect(await newest(docs, "quarterly sales plan", 15, 100)).toBeUndefined()
    expect(await newest(docs, "another title here")).toBeUndefined()
  })

  it("picks the newest across more same-titled documents than one statement binds", async () => {
    const docs: Doc[] = Array.from({ length: 1_203 }, (_, n) => ({ title: "Daily stand-up notes", day: n % 200 }))
    // The newest (day 199) first appears at n = 199; later copies of day 199 have higher ids and win the tie.
    docs.push({ title: "Daily stand-up notes", day: 250 })
    expect(await newest(docs, "daily stand up notes")).toBe(`document:${docs.length}`)
    docs.pop()
    const tie = Math.max(...docs.flatMap((doc, n) => (doc.day === 199 ? [n + 1] : [])))
    expect(await newest(docs, "daily stand up notes")).toBe(`document:${tie}`)
    // The newest in the first statement's ids stays the answer when later ones hold only older copies.
    docs[9] = { title: "Daily stand-up notes", day: 250 }
    expect(await newest(docs, "daily stand up notes")).toBe("document:10")
  })
})
