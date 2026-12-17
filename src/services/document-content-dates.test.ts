import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { allHitItem } from "../cli/messenger/search-answers.js"
import { type MessageStore, openStore } from "../store/store.js"
import { searchAll } from "./search-all.js"

// A synthetic Sheet of payments, edited in October after the quarter its rows record.
const EDITED = "2026-10-23T09:00:00Z"
const account = { provider: "synthetic", account: "500" }
const live: MessageStore[] = []
afterEach(async () => {
  for (const store of live.splice(0)) await store.close()
})

const row = (n: number, day: string, client: string, amount: number) =>
  `Row ${n}: Date: ${day} · Client: ${client} · Amount: ${amount} · Note: monthly retainer payment as agreed`

const SHEET_ROWS = [
  "# Tab 1",
  ...Array.from({ length: 40 }, (_, n) => row(n + 1, `2026-0${1 + (n % 5)}-1${n % 9}`, "Northwind Synthetic", 100 + n)),
  row(41, "2026-07-01", "Northwind Synthetic", 700),
  row(42, "15.08.2026", "Northwind Synthetic", 800),
  row(43, "2026-09-30", "Northwind Synthetic", 900),
  row(44, "2026-10-01", "Northwind Synthetic", 1000),
  row(45, "30.06.2026", "Northwind Synthetic", 600),
  row(46, "07/08/2026", "Northwind Synthetic", 750),
].join("\n")

const seeded = async () => {
  const store = await openStore({
    path: join(mkdtempSync(join(tmpdir(), "content-dates-")), "store.db"),
    now: () => Date.parse("2026-11-01T10:00:00Z"),
  })
  live.push(store)
  const folder = await store.notes.addFolder({ name: "google-drive:synthetic-owner" })
  await store.accounts.saveProfile("drive", "personal", { provider: "folder", account: folder.name })
  const save = (path: string, title: string, text: string, modifiedAt = EDITED) =>
    store.notes.saveFileNote({
      folderId: folder.id,
      path,
      title,
      text,
      frontMatter: { source: "google-drive", modifiedAt },
    })
  const sheet = (await save("payments.md", "Payments ledger", SHEET_ROWS)).note
  // Edited at the same time, with no line dated inside the quarter.
  const other = (
    await save(
      "plan.md",
      "Payments plan",
      `# Tab 1\n${Array.from({ length: 30 }, (_, n) => row(n, "2026-03-02", "Other Synthetic", n)).join("\n")}`,
    )
  ).note
  await store.searchIndex.upkeep()
  return { store, sheet, other, save }
}

const refsOf = async (store: MessageStore, text: string, exact = true) =>
  (await search(store, text, exact)).items.map(({ ref }) => ref)

const search = (store: MessageStore, text: string, exact = true) =>
  searchAll(store, account, {
    source: "drive:personal",
    text,
    exact,
    limit: 10,
    timezone: "UTC",
    now: Date.parse("2026-11-01T10:00:00Z"),
  })

describe("a document dated by its own lines", () => {
  it("keeps a Sheet edited after a date window when its rows are dated inside it, and shows those rows", async () => {
    const { store, sheet, other } = await seeded()
    const found = await search(store, "payment date:[2026-07-01 TO 2026-09-30]")
    expect(found.items.map(({ ref }) => ref)).toEqual([sheet.ref])
    const item = allHitItem(found.items[0] as (typeof found.items)[number])
    expect(item).toMatchObject({ kind: "document", timestamp: "2026-10-23T09:00:00.000Z", dated_inside: 3 })
    // The rows of the window, the boundary days included; not the day after, the day before, or a slash date.
    for (const amount of [700, 800, 900]) expect(item.excerpt).toContain(`Amount: ${amount} `)
    for (const amount of [1000, 600, 750, 100]) expect(item.excerpt).not.toContain(`Amount: ${amount} `)
    expect(item.text_length).toBe(Array.from(SHEET_ROWS).length)
    expect(found.items.some(({ ref }) => ref === other.ref)).toBe(false)
  })

  it("reads the document's own date only under an open window", async () => {
    const { store, sheet } = await seeded()
    expect(await refsOf(store, "payment date:[* TO 2026-09-30]")).not.toContain(sheet.ref)
  })

  it("reads the document's own date only under a NOT: a later edit stays outside the window", async () => {
    const { store, sheet, other } = await seeded()
    expect(await refsOf(store, "payment -date:[2026-07-01 TO 2026-09-30]")).toEqual(
      expect.arrayContaining([sheet.ref, other.ref]),
    )
  })

  it("keeps a document by its lines only when it was edited after the window", async () => {
    const { store, save } = await seeded()
    // Written in June, before the quarter its rows plan: its own date answers for it.
    const plan = (await save("june.md", "Payments schedule", SHEET_ROWS, "2026-06-01T09:00:00Z")).note
    await store.searchIndex.upkeep()
    expect(await refsOf(store, "payment date:[2026-07-01 TO 2026-09-30]")).not.toContain(plan.ref)
  })

  it("drops a document once an edit takes its dated lines out of the window", async () => {
    const { store, sheet, save } = await seeded()
    expect(await refsOf(store, "payment date:[2026-07-01 TO 2026-09-30]")).toEqual([sheet.ref])
    await save("payments.md", "Payments ledger", SHEET_ROWS.replaceAll("2026-0", "2025-0").replaceAll(".2026", ".2025"))
    await store.searchIndex.upkeep()
    expect(await refsOf(store, "payment date:[2026-07-01 TO 2026-09-30]")).toEqual([])
  })

  it("keeps a note the owner wrote by its dated lines too", async () => {
    const { store } = await seeded()
    const note = await store.notes.addNote({
      text: `Synthetic payments log\n\n## 2026-08-03 retainer\npayment received\n${"filler line\n".repeat(150)}`,
    })
    await store.searchIndex.upkeep()
    const found = await searchAll(store, account, {
      text: "payment date:[2026-07-01 TO 2026-09-30]",
      exact: true,
      limit: 10,
      timezone: "UTC",
      now: Date.parse("2026-11-01T10:00:00Z"),
    })
    expect(found.items.map(({ ref }) => ref)).toContain(note.ref)
  })

  it("keeps the matched passage under a named period when no dated line holds the asked words", async () => {
    const { store, save } = await seeded()
    const minutes = [
      "Synthetic minutes",
      "## 2026-08-03",
      ...Array.from({ length: 40 }, (_, n) => `item ${n} about the office move`),
      "## Later",
      "the auditor asked about the retainer invoices",
    ].join("\n")
    const doc = (await save("minutes.md", "Minutes", minutes)).note
    await store.searchIndex.upkeep()
    const found = await search(store, "what did the auditor ask about invoices in August 2026?", false)
    const hit = found.items.find(({ ref }) => ref === doc.ref)
    expect(hit?.text).toContain("auditor asked")
  })

  it("shows the rows of a period the question's words name, and ranks the Sheet inside it", async () => {
    const { store, sheet, other } = await seeded()
    // Without a period the plan ranks above the Sheet.
    expect((await search(store, "payments", false)).items.map(({ ref }) => ref)).toEqual([other.ref, sheet.ref])
    const found = await search(store, "what payments came in July to September 2026?", false)
    expect(found.period).toMatchObject({ from: "2026-07-01", to: "2026-09-30" })
    expect(found.items.map(({ ref }) => ref)).toEqual([sheet.ref, other.ref])
    const item = allHitItem(found.items[0] as (typeof found.items)[number])
    expect(item.dated_inside).toBe(3)
    for (const amount of [700, 800, 900]) expect(item.excerpt).toContain(`Amount: ${amount} `)
    expect(allHitItem(found.items[1] as (typeof found.items)[number]).dated_inside).toBeUndefined()
  })
})
