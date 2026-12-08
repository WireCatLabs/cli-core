import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { expect, it } from "vitest"

// crm-changes writes `?N` on purpose and binds through `usedParams`, which turns each into a plain `?`.
const BINDS_THROUGH_USED_PARAMS = new Set(["crm-changes.ts"])

it("binds plain ? parameters, never a numbered ?N", () => {
  // node:sqlite before Node 22.23 binds no `?N` from a list of values ("column index out of range"), and every CLI
  // supports Node 22.16. No test reached such a query on the old Node three times: #3034, #3582, #3844.
  const numbered: string[] = []
  const dir = import.meta.dirname
  for (const name of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    if (!name.endsWith(".ts") || name.endsWith(".test.ts") || BINDS_THROUGH_USED_PARAMS.has(name)) continue
    readFileSync(join(dir, name), "utf8")
      .split("\n")
      .forEach((line, at) => {
        if (!/^\s*(\/\/|\*)/.test(line) && /["'`][^"'`]*\?\d+\b/.test(line)) numbered.push(`${name}:${at + 1}`)
      })
  }
  expect(numbered).toEqual([])
})
