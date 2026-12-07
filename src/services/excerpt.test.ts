import { describe, expect, it } from "vitest"
import { excerpt, LONG_PASSAGE_CHARS, noteExcerpt, notePassage } from "./excerpt.js"

describe("excerpt", () => {
  it("**centres on the place holding the most query words**, in any form, not on the first word found", () => {
    const text = `${"Матч перенесли, все в курсе. ".repeat(6)}Где собираемся: клуб, разминочная зона, сбор команды перед матчем в 9:40. ${"Прочее. ".repeat(30)}`

    const shown = excerpt(text, "сбор команды перед матчем")

    expect(shown).toContain("сбор команды перед матчем в 9:40")
    expect(shown.startsWith("…")).toBe(true)
  })

  it("keeps a short text whole", () => {
    expect(excerpt("Итоговый реестр уйдёт в банк в 9:40", "реестр")).toBe("Итоговый реестр уйдёт в банк в 9:40")
  })

  it("keeps a zero-width no-break space someone wrote, which JavaScript counts as white space", () => {
    expect(excerpt("the rules\u200b\ufeff now", "rules")).toBe("the rules\u200b\ufeff now")
    expect(noteExcerpt("the rules\u200b\ufeff\nnow", "rules")).toBe("the rules\u200b\ufeff now")
  })
})

describe("a long note's passage", () => {
  const opening =
    "Kestrel will move service traffic to Tidewater's secondary region for a controlled exercise. Customers may " +
    "notice brief interruptions while the work is under way, and support will watch the queue closely."
  const filler = Array.from(
    { length: 30 },
    (_, n) => `- Support step ${n}: check the queue and record what customers saw.`,
  )
  const text = [
    "# Hosting exercise",
    "",
    opening,
    "",
    ...filler.slice(0, 15),
    "",
    "| Topic | Position | Owner |",
    "|---|---|---|",
    "| Tidewater test fee | \u00a34,708 | Jackie |",
    "| Customer notice | Drafted | Jackie |",
    "",
    ...filler.slice(15),
  ].join("\n")
  const note = { title: "Hosting exercise", text }
  const openingChunk = { start: "Hosting exercise\n\n".length, end: "Hosting exercise\n\n".length + 400 }

  it("**shows the line holding more of the asked words, with the lines beside it**, not the opening meaning chose", () => {
    const shown = notePassage(note, openingChunk, "what was the Tidewater test fee?", { byWords: true })

    expect(shown).toContain("| Tidewater test fee | \u00a34,708 | Jackie |")
    expect(shown).toContain("| Topic | Position | Owner |")
    expect(shown.length).toBeLessThanOrEqual(LONG_PASSAGE_CHARS + 2)
  })

  it("keeps the chunk meaning chose when no line holds more of the asked words", () => {
    const shown = notePassage(note, openingChunk, "Tidewater secondary region", { byWords: true })

    expect(shown).toContain("Tidewater's secondary region")
    expect(shown).not.toContain("\u00a34,708")
  })

  it("**shows the row of a sheet that holds the rare asked word**, not the header rows that hold only its name", () => {
    const sheet = [
      "# Sheet1",
      "Row 2: Brindle renewal: Account overview",
      "Row 4: Brindle renewal: Account; B: Owner; C: Service area; D: Current position",
      "Row 5: Brindle renewal: Brindle Analytics; B: Jackie Drummond; C: Customer operations",
      "",
      "# Commercial outline",
      "Row 4: Commercial outline: Annual value; B: Renewal quote; C: £115,500; D: Jackie Drummond",
      "Row 5: Commercial outline: Discount; B: Renewal quote; C: 15; D: Jackie Drummond",
      ...Array.from(
        { length: 20 },
        (_, n) => `Row ${n + 6}: Brindle review: Item ${n}; B: Renewal terms; C: Jackie Drummond; D: Keep it practical`,
      ),
    ].join("\n")
    const header = { start: "Brindle renewal\n\n".length, end: "Brindle renewal\n\n".length + 300 }

    const shown = notePassage({ title: "Brindle renewal", text: sheet }, header, "Brindle renewal qoute discount", {
      byWords: true,
    })

    expect(shown).toContain("Discount; B: Renewal quote; C: 15")
  })

  it("leaves a short note whole", () => {
    expect(notePassage({ title: "x", text: "Tidewater test fee \u00a34,708" }, { start: 0, end: 10 }, "test fee")).toBe(
      "Tidewater test fee \u00a34,708",
    )
  })
})
