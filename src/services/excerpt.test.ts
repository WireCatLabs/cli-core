import { describe, expect, it } from "vitest"
import { excerpt } from "./excerpt.js"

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
})
