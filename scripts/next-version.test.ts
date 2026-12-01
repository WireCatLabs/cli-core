import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
// @ts-expect-error a plain .mjs script, untyped
import { nextVersion, staleCliBase } from "./next-version.mjs"

const repo = (changelog: string, fragments: Record<string, string> = {}) => {
  const root = mkdtempSync(join(tmpdir(), "next-version-"))
  writeFileSync(join(root, "CHANGELOG.md"), changelog)
  mkdirSync(join(root, "changes"))
  for (const [name, text] of Object.entries(fragments)) writeFileSync(join(root, "changes", name), text)
  return root
}

const released = (version: string) => `# Changelog\n\n## ${version} — 20.11.2026\n\n### Fixed\n\n- **A fix.**\n`
const fragment = (heading: string) => ({ "x.md": `### ${heading}\n\n- **Something.**\n` })

describe("nextVersion", () => {
  it("steps a taken version by a patch without a root, as ci.yml's version job calls it", async () => {
    expect(await nextVersion("3.2.0", "3.2.0", '["3.2.0"]')).toBe("3.2.1")
    expect(await nextVersion("3.3.0", "3.2.0", '["3.2.0"]')).toBe("3.3.0")
    expect(await nextVersion("1.0.0-rc.1", "0.736.0", '["0.736.0"]')).toBe("1.0.0-rc.1")
  })

  it("makes a fix or an addition a patch", async () => {
    expect(await nextVersion("3.2.0", "3.2.0", '["3.2.0"]', repo(released("3.2.0"), fragment("Fixed")))).toBe("3.2.1")
    expect(await nextVersion("3.2.0", "3.2.0", '["3.2.0"]', repo(released("3.2.0"), fragment("Added")))).toBe("3.2.1")
  })

  it("makes a break a minor, never a major", async () => {
    const root = repo(released("3.2.0"), fragment("Changed — may break callers"))
    expect(await nextVersion("3.2.0", "3.2.0", '["3.2.0"]', root)).toBe("3.3.0")
    expect(await nextVersion("3.2.0", "3.2.0", '["3.2.0", "3.3.0"]', root)).toBe("3.3.1")
  })

  it("follows a taken x.y.0 with a patch when the fragments only add and fix", async () => {
    const root = repo(released("3.6.3"), { ...fragment("Added"), "y.md": "### Fixed\n\n- **Other.**\n" })
    expect(await nextVersion("3.6.3", "3.6.3", '["3.6.3"]', root)).toBe("3.6.4")
    expect(await nextVersion("3.7.0", "3.7.0", '["3.7.0"]', repo(released("3.7.0"), fragment("Added")))).toBe("3.7.1")
  })

  it("raises the minor for an addition only with --minor", async () => {
    const root = repo(released("3.6.3"), fragment("Added"))
    expect(await nextVersion("3.6.3", "3.6.3", '["3.6.3"]', root, { minor: true })).toBe("3.7.0")
    expect(await nextVersion("3.7.0", "3.6.3", '["3.6.3"]', root, { minor: true })).toBe("3.7.0")
  })

  it("keeps a major the owner set in package.json", async () => {
    expect(await nextVersion("4.0.0", "3.2.0", '["3.2.0"]', repo(released("3.2.0"), fragment("Fixed")))).toBe("4.0.0")
  })

  it("levels a section dated by hand with the fragments collected into it", async () => {
    const root = repo(`# Changelog\n\n## 3.2.1 — 23.11.2026\n\n${released("3.2.0").slice(13)}`, fragment("Removed"))
    expect(await nextVersion("3.2.1", "3.2.0", '["3.2.0"]', root)).toBe("3.3.0")
  })
})

describe("staleCliBase", () => {
  const install = (pinned: string, installed?: string) => {
    const root = mkdtempSync(join(tmpdir(), "next-version-pin-"))
    writeFileSync(join(root, "package.json"), JSON.stringify({ devDependencies: { "@wirecat/cli-base": pinned } }))
    if (installed) {
      mkdirSync(join(root, "node_modules/@wirecat/cli-base"), { recursive: true })
      writeFileSync(join(root, "node_modules/@wirecat/cli-base/package.json"), JSON.stringify({ version: installed }))
    }
    return root
  }

  it("refuses node_modules older than the pin, which published cli-core 3.7.0 as a minor", () => {
    expect(staleCliBase(install("3.1.2", "1.0.0"))).toBe(
      "node_modules has @wirecat/cli-base 1.0.0, package.json pins 3.1.2: run pnpm install first",
    )
    expect(staleCliBase(install("3.1.2"))).toBe("@wirecat/cli-base is not installed: run pnpm install first")
    expect(staleCliBase(install("3.1.2", "3.1.2"))).toBeUndefined()
  })
})
