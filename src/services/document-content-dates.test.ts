import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { allHitItem } from "../cli/messenger/search-answers.js"
import { type MessageStore, openStore } from "../store/store.js"
import { datedExcerpt } from "./excerpt.js"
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

  it("keeps the matched passage when only the month that named the period stands in a dated line", async () => {
    const { store, save } = await seeded()
    const minutes = [
      "Synthetic minutes",
      "2026-08-03 August planning",
      ...Array.from({ length: 40 }, (_, n) => `item ${n} about the office move`),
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

  it("shows every row of a named period once one of them holds an asked word, those rows first", async () => {
    const { store, save } = await seeded()
    // A list question needs each row of the period, also one worded unlike the question (the Drive bench's Sheet,
    // 2026-12-17: one of its 2 rows of the quarter showed).
    const ledger = [
      "# Tab 1",
      ...Array.from({ length: 40 }, (_, n) => `Row ${n + 1}: 2026-0${1 + (n % 5)}-1${n % 9}; filler entry ${n}; 1${n}`),
      "Row 41: 2026-07-05; transfer from the client, not yet passed on; 700",
      "Row 42: 2026-08-20; deposit received for the site; 800",
      "Row 43: 2026-09-12; Westwind payment by the contract; 900",
    ].join("\n")
    const doc = (await save("ledger.md", "Ledger", ledger)).note
    await store.searchIndex.upkeep()
    const found = await search(store, "what Westwind payments came in July to September 2026?", false)
    const hit = found.items.find(({ ref }) => ref === doc.ref)
    if (!hit) throw new Error("the ledger is not on the page")
    const item = allHitItem(hit)
    expect(item.dated_inside).toBe(3)
    const at = [
      "Westwind payment by the contract; 900",
      "not yet passed on; 700",
      "deposit received for the site; 800",
    ].map((line) => item.excerpt.indexOf(line))
    // All three rows, the one holding the asked words first, the other two in the record's order; nothing left out.
    expect(at.every((one) => one >= 0)).toBe(true)
    expect(at).toEqual([...at].sort((a, b) => a - b))
    expect(item.excerpt).not.toContain("more lines dated")
  })

  it("shows a Russian period's rows worded unlike the question, those holding more asked words first", async () => {
    const { store, save } = await seeded()
    // «оплата» and «платежей» are two words, not two forms of one (stems «оплат» and «платеж»): only showing every row
    // of the period keeps that row.
    const ledger = [
      "# Лист 1",
      ...Array.from(
        { length: 40 },
        (_, n) => `Строка ${n + 1}: 2026-0${1 + (n % 5)}-1${n % 9}; прочие расходы ${n}; 1${n}`,
      ),
      "Строка 41: 2026-07-05; Восход, поступление за сайт; 700",
      "Строка 42: 2026-08-20; оплата от клиента, еще не передана; 800",
      "Строка 43: 2026-09-12; Восход, платеж по договору; 900",
    ].join("\n")
    const doc = (await save("ledger-ru.md", "Учет", ledger)).note
    await store.searchIndex.upkeep()
    const found = await search(store, "сколько платежей от Восхода пришло с июля по сентябрь 2026?", false)
    const hit = found.items.find(({ ref }) => ref === doc.ref)
    if (!hit) throw new Error("the ledger is not on the page")
    const item = allHitItem(hit)
    expect(item.dated_inside).toBe(3)
    const at = ["платеж по договору; 900", "поступление за сайт; 700", "оплата от клиента"].map((line) =>
      item.excerpt.indexOf(line),
    )
    expect(at.every((one) => one >= 0)).toBe(true)
    expect(at).toEqual([...at].sort((a, b) => a - b))
  })

  it("keeps the rows holding the asked words when a named period's rows do not all fit", async () => {
    const { store, save } = await seeded()
    const ledger = [
      "# Tab 1",
      ...Array.from(
        { length: 30 },
        (_, n) =>
          `Row ${n + 1}: 2026-08-${String(n + 1).padStart(2, "0")}; ${n >= 24 && n <= 26 ? `Southwind payment ${n}` : `office supplies and other costs ${n}`}; 1${n}`,
      ),
    ].join("\n")
    const doc = (await save("south.md", "Ledger", ledger)).note
    await store.searchIndex.upkeep()
    const found = await search(store, "what Southwind payments came in August 2026?", false)
    const hit = found.items.find(({ ref }) => ref === doc.ref)
    if (!hit) throw new Error("the ledger is not on the page")
    const item = allHitItem(hit)
    expect(item.dated_inside).toBe(30)
    for (const n of [24, 25, 26]) expect(item.excerpt).toContain(`Southwind payment ${n};`)
    expect(item.excerpt).toMatch(/more lines dated 2026-08-01…2026-08-31: read the whole record\)$/)
  })

  it("caps hundreds of rows of the window and names exactly how many are left, and how to read them", async () => {
    const { store, save } = await seeded()
    const day = (n: number) => `2026-0${7 + (n % 3)}-${String(1 + (n % 28)).padStart(2, "0")}`
    const many = ["# Tab 1", ...Array.from({ length: 300 }, (_, n) => row(n + 1, day(n), "Eastwind", n))].join("\n")
    const doc = (await save("many.md", "Eastwind ledger", many)).note
    await store.searchIndex.upkeep()
    const found = await search(store, "Eastwind payment date:[2026-07-01 TO 2026-09-30]")
    const hit = found.items.find(({ ref }) => ref === doc.ref)
    if (!hit) throw new Error("the ledger is not on the page")
    const item = allHitItem(hit)
    expect(item.dated_inside).toBe(300)
    const shown = item.excerpt.match(/Row \d+:/g)?.length ?? 0
    expect(shown).toBeGreaterThan(0)
    const tail = item.excerpt.match(/…\(\+(\d+) more lines dated 2026-07-01…2026-09-30: read the whole record\)$/)
    expect(Number(tail?.[1])).toBe(300 - shown)
    // Under wcat's 1,200 characters a hit, so the tail is never cut off.
    expect(item.excerpt.length).toBeLessThanOrEqual(1100)
  })
})

describe("the excerpt of a record's lines dated in a period", () => {
  const QUARTER = { from: "2026-07-01", to: "2026-09-30" }
  const filler = Array.from({ length: 40 }, (_, n) => `background line ${n} about the office move`)

  it("gives a line dated by its heading that day, as it may stand apart from the heading", () => {
    const minutes = [
      "Synthetic minutes",
      ...filler,
      "## 2026-08-12",
      "- reviewed the office lease",
      "- Acme payment agreed for the site",
    ].join("\n")
    const shown = datedExcerpt(minutes, QUARTER, "Acme payment in the third quarter", { periodWords: [] })
    expect(shown?.startsWith("… [2026-08-12] - Acme payment agreed for the site")).toBe(true)
    expect(shown).toContain("## 2026-08-12")
    expect(shown).toContain("[2026-08-12] - reviewed the office lease")
  })

  it("cuts a line longer than the excerpt around the asked words", () => {
    const long = `2026-08-12 ${"long preamble words ".repeat(80)}the Acme payment arrived ${"tail ".repeat(60)}`
    const shown = datedExcerpt([...filler, long].join("\n"), QUARTER, "Acme payment") ?? ""
    expect(shown).toContain("Acme payment arrived")
    expect(shown.length).toBeLessThanOrEqual(1100)
  })

  it("keeps the record's order under a date: window with no asked word in the lines", () => {
    const rows = ["2026-07-02 first", "2026-08-02 second", "2026-09-02 third"]
    const shown = datedExcerpt([...filler, ...rows].join("\n"), QUARTER, "date:[2026-07-01 TO 2026-09-30]") ?? ""
    expect(shown).toBe(`… ${rows.join(" ")}`)
  })
})
