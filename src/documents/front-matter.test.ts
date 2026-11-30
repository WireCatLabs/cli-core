import { describe, expect, it } from "vitest"
import { withoutFrontMatter } from "./front-matter.js"

describe("withoutFrontMatter", () => {
  it("drops the block a file opens with, closed by --- or ...", () => {
    expect(withoutFrontMatter("---\ndate: 2026-03-10\nauthor: Maren Dovik\n---\nRunners meet on Tuesdays.")).toBe(
      "Runners meet on Tuesdays.",
    )
    expect(withoutFrontMatter("﻿---\r\ndate: 2026-03-10\r\n...\r\n\r\nRunners meet.")).toBe("Runners meet.")
  })

  it("keeps a rule with no closing line, and a rule further down", () => {
    expect(withoutFrontMatter("---\nRunners meet on Tuesdays.")).toBe("---\nRunners meet on Tuesdays.")
    expect(withoutFrontMatter("Plan\n---\nauthor: A\n---\n")).toBe("Plan\n---\nauthor: A\n---\n")
  })
})
