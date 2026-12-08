import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { COMMENTING_CRMS, RECORDING_SOURCES } from "../recordings/rule.js"
import { TRANSCRIBERS } from "../recordings/source-cli.js"
import { WIRECAT_TOOLS, withCurrentEnvNames, withoutProfileOf } from "./wirecat-tools.js"

const SRC = fileURLToPath(new URL("..", import.meta.url))

const sources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === "testing" ? [] : sources(path)
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : []
  })

// Stored ids (`memo:bulk`, `memo-scan`), memo's unit names and its old folder stay until store version 79 and wcat's
// first start move them; `search all`'s frozen template is the text CLIs reviewed before the split. The migrations
// are history: version 79's statements name the old `memo` values they rename.
const KEPT = /\bmemo[:\-|*]|cli-memo/g
const FROZEN = new Set(["cli/contract-templates.ts", "store/sqlite/migrations.generated.ts"])

describe("WireCat's tools", () => {
  it("name wcat and files, never memo, in what a person or an agent reads", () => {
    const named = sources(SRC).flatMap((path) => {
      const file = relative(SRC, path)
      if (FROZEN.has(file)) return []
      return readFileSync(path, "utf8")
        .split("\n")
        .flatMap((line, at) => {
          if (/^\s*(\/\/|\*|\/\*)/.test(line)) return []
          return /\bmemo\b/.test(line.replace(KEPT, "")) ? [`${file}:${at + 1}`] : []
        })
    })
    expect(named).toEqual([])
    expect(WIRECAT_TOOLS.map((tool) => tool.command)).toEqual(expect.arrayContaining(["wcat", "files"]))
  })

  it("**list every tool a recording rule runs**, so core knows its variables", () => {
    const commands = WIRECAT_TOOLS.map((tool) => tool.command)
    expect(commands).toEqual(
      expect.arrayContaining([...TRANSCRIBERS, ...RECORDING_SOURCES, ...COMMENTING_CRMS, "notion"]),
    )
  })

  it("**start every prefix with WC** (WC-CMD-35)", () => {
    expect(WIRECAT_TOOLS.filter((tool) => !tool.envPrefix.startsWith("WC"))).toEqual([])
  })

  it("**never share a prefix**, old or new, so no two tools read the same variable", () => {
    const prefixes = WIRECAT_TOOLS.flatMap((tool) => [
      tool.envPrefix,
      ...(tool.legacyEnvPrefix ? [tool.legacyEnvPrefix] : []),
    ])
    // Without `_` in a prefix, `<A>_<NAME>` and `<B>_<OTHER>` are one variable only when A is B.
    for (const prefix of prefixes) expect(prefix).toMatch(/^[A-Z][A-Z0-9]*$/)
    expect(new Set(prefixes).size).toBe(prefixes.length)
  })
})

describe("withoutProfileOf", () => {
  const env = { WCNOTION_PROFILE: "work", NOTION_PROFILE: "theirs", WCNOTION_TIMEOUT: "5", PATH: "/bin" }

  it("**drops the tool's own profile variable** and keeps a variable of the same name without WC", () => {
    expect(withoutProfileOf(env, "notion")).toEqual({ NOTION_PROFILE: "theirs", WCNOTION_TIMEOUT: "5", PATH: "/bin" })
  })

  it("**drops the old name too**, for an installed copy from before the rename", () => {
    const tools = [
      { command: "tg", appName: "tg-cli", envPrefix: "WCTG", legacyEnvPrefix: "TG", package: "", does: "" },
    ]
    expect(withoutProfileOf({ WCTG_PROFILE: "a", TG_PROFILE: "b", TG_TIMEOUT: "5" }, "tg", tools)).toEqual({
      TG_TIMEOUT: "5",
    })
  })

  it("**refuses a tool it does not list**", () => {
    expect(() => withoutProfileOf(env, "nope")).toThrow("nope is not in WIRECAT_TOOLS")
  })
})

describe("withCurrentEnvNames", () => {
  it("**moves a saved schedule's old names to the WC ones** and keeps the rest", () => {
    expect(withCurrentEnvNames({ TG_PROFILE: "work", TG_STATE_DIR: "/s", PATH: "/bin", TGX_A: "1" }, "WCTG")).toEqual({
      WCTG_PROFILE: "work",
      WCTG_STATE_DIR: "/s",
      PATH: "/bin",
      TGX_A: "1",
    })
  })

  it("**keeps a new name that is set** over the old one", () => {
    expect(withCurrentEnvNames({ WCTG_PROFILE: "new", TG_PROFILE: "old" }, "WCTG")).toEqual({ WCTG_PROFILE: "new" })
  })

  it("**leaves a tool that has not moved yet alone**, and other tools' names", () => {
    const saved = { MAIL_PROFILE: "work", MAIL_CONFIG_DIR: "/c", TG_PROFILE: "x" }
    expect(withCurrentEnvNames(saved, "MAIL")).toEqual(saved)
    expect(withCurrentEnvNames(saved, "WCMAIL")).toEqual({
      WCMAIL_PROFILE: "work",
      WCMAIL_CONFIG_DIR: "/c",
      TG_PROFILE: "x",
    })
  })
})
