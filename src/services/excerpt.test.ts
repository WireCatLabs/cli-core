import { describe, expect, it } from "vitest"
import { excerpt, noteExcerpt } from "./excerpt.js"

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
