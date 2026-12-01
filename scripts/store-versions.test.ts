import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { MANIFEST } from "../src/store/sqlite/manifest.js"
import { manifestRows, versionProblems } from "./store-versions.ts"

const row = (version: number, slug = "x") => ({ name: `20261201000000_version-${version}-${slug}`, version })

describe("store-versions", () => {
  it("reads every row of the manifest as the store does", () => {
    const source = readFileSync(new URL("../src/store/sqlite/manifest.ts", import.meta.url), "utf8")
    expect(manifestRows(source)).toEqual(MANIFEST.map(({ name, version }) => ({ name, version })))
  })

  it("passes new versions above main's, and a second folder of the pull request's own new version", () => {
    expect(versionProblems([row(85)], [row(85), row(86), row(86, "words")])).toEqual([])
    expect(versionProblems([row(85)], [row(85)])).toEqual([])
  })

  it("**refuses a version main already holds**, as two branches that both took the next free one", () => {
    const problems = versionProblems([row(85), row(86, "first")], [row(85), row(86, "first"), row(86, "second")])
    expect(problems).toHaveLength(1)
    expect(problems[0]).toMatch(/version-86-second: version 86 is taken, main already speaks 86\. Renumber .* to 87/)
  })
})
