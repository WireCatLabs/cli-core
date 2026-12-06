import { describe, expect, it } from "vitest"
import { excerpt, noteExcerpt, notePassage, PASSAGE_CHARS } from "./excerpt.js"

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

  // A snippet that jumped to the best word line scored lower in a full agent benchmark run (3.16.0, 2026-12-06).
  it("**keeps the chunk meaning chose**, up to a passage, though a later line holds more of the asked words", () => {
    const shown = notePassage(note, openingChunk, "what was the Tidewater test fee?", { byWords: true })

    expect(shown).toContain("Tidewater's secondary region")
    expect(shown).not.toContain("\u00a34,708")
    expect(shown.length).toBeLessThanOrEqual(PASSAGE_CHARS + 2)
  })

  it("keeps the chunk meaning chose when no line holds more of the asked words", () => {
    const shown = notePassage(note, openingChunk, "Tidewater secondary region", { byWords: true })

    expect(shown).toContain("Tidewater's secondary region")
    expect(shown).not.toContain("\u00a34,708")
  })

  it("leaves a short note whole", () => {
    expect(notePassage({ title: "x", text: "Tidewater test fee \u00a34,708" }, { start: 0, end: 10 }, "test fee")).toBe(
      "Tidewater test fee \u00a34,708",
    )
  })
})
