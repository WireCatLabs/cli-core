import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Command } from "commander"
import { describe, expect, it } from "vitest"
import { REFERENCE_BYTES, SKILL_BYTES, validateSkill } from "./validate.js"

const source = (front = "name: fixture\ndescription: A focused synthetic skill", body = "") =>
  `---\n${front}\n---\n${body}`

describe("portable skill validation", () => {
  it("reads folded YAML and rejects malformed continuation, duplicate keys and nonobjects", () => {
    expect(validateSkill(source("name: fixture\ndescription: >-\n  A focused\n  synthetic skill"))).toEqual([])
    for (const front of [
      "name: fixture\ndescription: first\nsecond",
      "name: one\nname: two\ndescription: test",
      "- name",
      "null",
    ])
      expect(validateSkill(source(front))).not.toEqual([])
    expect(validateSkill("no frontmatter")).not.toEqual([])
  })
  it("checks naming, lengths, supported fields and emitted version", () => {
    expect(
      validateSkill(source("name: fixture\ndescription: test\nmetadata:\n  version: '1.2.3'"), {
        folder: "fixture",
        version: "1.2.3",
      }),
    ).toEqual([])
    for (const front of [
      "name: Bad--Name\ndescription: test",
      `name: fixture\ndescription: '${"x".repeat(1025)}'`,
      "name: fixture\ndescription: ''",
      "name: fixture\ndescription: test\nversion: 1",
      "name: fixture\ndescription: test\nmetadata:\n  version: 123",
      "name: fixture\ndescription: test\ncompatibility: 123",
    ])
      expect(validateSkill(source(front))).not.toEqual([])
    expect(validateSkill(source(), { folder: "other", version: "1.2.3" })).toHaveLength(2)
  })
  it("accepts OpenClaw's declarations as a mapping at metadata.openclaw, and only there", () => {
    const openclaw =
      "metadata:\n  version: '1.2.3'\n  openclaw:\n    requires:\n      bins: [fixture]\n    install:\n" +
      "      - kind: node\n        package: '@wirecat/fixture'\n        bins: [fixture]"
    expect(validateSkill(source(`name: fixture\ndescription: test\n${openclaw}`), { version: "1.2.3" })).toEqual([])
    for (const metadata of ["  author: [a]", "  openclaw: []", "  openclaw: '{}'", "  openclaw: null"])
      expect(validateSkill(source(`name: fixture\ndescription: test\nmetadata:\n${metadata}`))).not.toEqual([])
  })
  it("checks local references and real command paths without executing examples", () => {
    const root = new Command("fixture").addCommand(
      new Command("stats").addCommand(new Command("messages").addCommand(new Command("show").argument("[text]"))),
    )
    expect(validateSkill(source(undefined, "`fixture stats messages show synthetic`"), { program: root })).toEqual([])
    expect(
      validateSkill(source(undefined, "```sh\nfixture personal stats messages show --json\n```"), { program: root }),
    ).toEqual([])
    expect(validateSkill(source(undefined, "`fixture stats absent`"), { program: root })).toEqual([
      "unknown skill command path: fixture stats absent",
    ])
    expect(validateSkill(source(undefined, "`fixture absent`"), { program: root })).not.toEqual([])
    expect(validateSkill(source(undefined, "[missing](references/absent.md)"), { file: import.meta.filename })).toEqual(
      ["missing skill reference: references/absent.md"],
    )
    expect(
      validateSkill(source(undefined, "[remote](https://example.test) [local](validate.ts)"), {
        file: import.meta.filename,
      }),
    ).toEqual([])
  })
  it("reads past a command word that holds a digit, and leaves a bare number to the arguments", () => {
    const root = new Command("fixture").addCommand(
      new Command("api")
        .addCommand(new Command("projects-v2").addCommand(new Command("list")))
        .addCommand(new Command("reports").addCommand(new Command("1-day"))),
    )
    const check = (line: string) => validateSkill(source(undefined, `\`${line}\``), { program: root })
    expect(check("fixture api projects-v2 list")).toEqual([])
    expect(check("fixture api reports 1-day")).toEqual([])
    expect(check("fixture api projects-v2 absent")).toEqual([
      "unknown skill command path: fixture api projects-v2 absent",
    ])
    expect(check("fixture api reports 2-day")).toEqual(["unknown skill command path: fixture api reports 2-day"])
    expect(check("fixture api reports 2026")).toEqual([])
    expect(check("fixture work api projects-v2 list")).toEqual([])
    expect(check("fixture api 7d")).toEqual(["unknown skill command path: fixture api 7d"])
  })
  it("validates the task skill shipped by the shared package", () => {
    const file = new URL("../../skills/link-conversations/SKILL.md", import.meta.url)
    expect(validateSkill(readFileSync(file, "utf8"), { folder: "link-conversations", file: file.pathname })).toEqual([])
  })

  it("checks the files a skill links as it checks SKILL.md, since an agent reads them in its place", () => {
    const folder = mkdtempSync(join(tmpdir(), "skill-"))
    mkdirSync(join(folder, "references"))
    writeFileSync(join(folder, "references", "tasks.md"), "`fixture absent`, [back](../SKILL.md), [gone](none.md)\n")
    const file = join(folder, "SKILL.md")
    const root = new Command("fixture").addCommand(new Command("stats"))
    writeFileSync(file, source(undefined, "[tasks](references/tasks.md)"))
    expect(validateSkill(readFileSync(file, "utf8"), { file, program: root })).toEqual([
      "tasks.md: missing skill reference: none.md",
      "tasks.md: unknown skill command path: fixture absent",
    ])
  })
  it("fails a SKILL.md over the byte limit it is given, and only then", () => {
    const content = source(undefined, "x".repeat(100))
    expect(validateSkill(content, { maxBytes: 1000 })).toEqual([])
    expect(validateSkill(content, { maxBytes: 50 })).toEqual([
      `SKILL.md is ${content.length} bytes, over 50: move what only some tasks need into linked files`,
    ])
  })
  it("caps SKILL.md at 6 KiB and a linked file at 12 KiB when no limit is given", () => {
    const sized = (bytes: number) => source(undefined, "x".repeat(bytes - source().length))
    expect(validateSkill(sized(SKILL_BYTES))).toEqual([])
    expect(validateSkill(sized(SKILL_BYTES + 1))).toEqual([
      `SKILL.md is ${SKILL_BYTES + 1} bytes, over ${SKILL_BYTES}: move what only some tasks need into linked files`,
    ])
    expect(validateSkill(sized(SKILL_BYTES + 1), { file: "/skill/references/tasks.md" })).toEqual([])
    expect(validateSkill(sized(REFERENCE_BYTES + 1), { file: "/skill/references/tasks.md" })).toEqual([
      `tasks.md is ${REFERENCE_BYTES + 1} bytes, over ${REFERENCE_BYTES}: move what only some tasks need into linked files`,
    ])
  })
  it("checks the description against a shorter limit only when asked", () => {
    const long = source(`name: fixture\ndescription: '${"x".repeat(401)}'`)
    expect(validateSkill(long)).toEqual([])
    expect(validateSkill(long, { maxDescription: 400 })).toEqual([
      "skill description is 401 characters, over 400: say what and when, no more",
    ])
  })
})
