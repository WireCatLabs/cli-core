import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { pathToFileURL } from "node:url"
import { CliError, type RenderFormat } from "@wirecat/cli-base"
import { describe, expect, it } from "vitest"
import { AGENTS, agentFor, askSetupAgent, installAgentSkill, SETUP_AGENTS, screenFor } from "./setup-screen.js"

const contextFor = (format: RenderFormat) => {
  const diagnostic: string[] = []
  const notes: string[] = []
  return {
    diagnostic,
    notes,
    context: {
      format,
      streams: { diagnostic: (text: string) => void diagnostic.push(text) },
      renderer: { note: (text: string) => void notes.push(text) },
    },
  }
}

describe("screenFor", () => {
  it("prints numbered headings and indented details to stderr for a person", () => {
    const { context, diagnostic, notes } = contextFor("pretty")
    const screen = screenFor(context, false, 3)
    screen.step(2, "Connect")
    screen.detail("scan the code")
    screen.title("Done")
    expect(diagnostic).toEqual(["\n[2/3] Connect", "      scan the code", "Done"])
    expect(notes).toEqual([])
    expect(screen.indent).toBe(6)
  })

  it("hides everything from a person under --quiet", () => {
    const { context, diagnostic } = contextFor("pretty")
    const screen = screenFor(context, true, 3)
    screen.step(1, "Connect")
    screen.detail("x")
    screen.title("y")
    expect(diagnostic).toEqual([])
  })

  it("keeps plain notes in a machine mode, quiet or not", () => {
    const { context, diagnostic, notes } = contextFor("json")
    const screen = screenFor(context, true, 5)
    screen.step(1, "Connect")
    screen.detail("scan")
    screen.title("Done")
    expect(notes).toEqual(["1/5 — Connect", "scan", "Done"])
    expect(diagnostic).toEqual([])
    expect(screen.indent).toBe(0)
  })
})

describe("agentFor", () => {
  const terminal = (answer?: string) => {
    const input = Object.assign(new PassThrough(), { isTTY: true })
    if (answer !== undefined) input.end(`${answer}\n`)
    return { input, output: new PassThrough() }
  }

  it("returns the given agent without asking", async () => {
    const { input } = terminal()
    expect(await agentFor({ format: "pretty", stdin: input }, "codex", 0)).toBe("codex")
  })

  it.each([
    ["a machine mode", "json", true],
    ["a pipe", "pretty", false],
  ] as const)("answers none without asking in %s", async (_name, format, tty) => {
    const input = Object.assign(new PassThrough(), { isTTY: tty })
    expect(await agentFor({ format, stdin: input }, undefined, 0)).toBe("none")
  })

  it.each([
    ["Claude ", "claude"],
    ["", "none"],
  ])("reads %j at a terminal as %s", async (answer, expected) => {
    const { input, output } = terminal(answer)
    expect(await agentFor({ format: "pretty", stdin: input }, undefined, 2, { input, output })).toBe(expected)
  })

  it("**says what a skill is and which folder each answer writes**, before the question", async () => {
    const { input, output } = terminal("")
    let shown = ""
    output.on("data", (chunk: Buffer) => {
      shown += chunk.toString()
    })
    const agents = SETUP_AGENTS
    await askSetupAgent({ format: "pretty", stdin: input }, undefined, 2, { input, output, command: "tg", agents })
    expect(shown).toContain(
      "  A skill is the instructions your AI agent reads to use tg. codex, cursor and gemini share ~/.agents/skills,\n" +
        "  claude reads ~/.claude/skills, all writes both. hermes also adds ~/.agents/skills to Hermes's settings (all does not).\n",
    )
    expect(shown).toContain("  Agent [codex/cursor/claude/gemini/hermes/all/none] (none): ")
  })

  it("**offers hermes only to a CLI that asks for it**, with the hint to match", async () => {
    const { input, output } = terminal("hermes")
    let shown = ""
    output.on("data", (chunk: Buffer) => {
      shown += chunk.toString()
    })
    const failure = await agentFor({ format: "pretty", stdin: input }, undefined, 0, { input, output }).catch(
      (error: unknown) => error,
    )
    expect(failure).toBeInstanceOf(CliError)
    expect(shown).toContain("claude reads ~/.claude/skills, and all writes both.\n")
    expect(shown).toContain("Agent [codex/cursor/claude/gemini/all/none] (none): ")
    const asked = terminal("hermes")
    expect(
      await askSetupAgent({ format: "pretty", stdin: asked.input }, undefined, 0, { ...asked, agents: SETUP_AGENTS }),
    ).toBe("hermes")
  })

  it("refuses an unknown agent and names the choices", async () => {
    const { input, output } = terminal("vim")
    const failure = await agentFor({ format: "pretty", stdin: input }, undefined, 0, { input, output }).catch(
      (error: unknown) => error,
    )
    expect(failure).toBeInstanceOf(CliError)
    expect((failure as CliError).message).toContain(AGENTS.join(", "))
  })

  it("stops when the signal is already aborted", async () => {
    const { input, output } = terminal("claude")
    const signal = AbortSignal.abort()
    await expect(
      agentFor({ format: "pretty", stdin: input }, undefined, 0, { input, output, signal }),
    ).rejects.toMatchObject({
      code: "cancelled",
    })
  })
})

describe("installAgentSkill", () => {
  const app = { command: "chat", appName: "chat-cli", version: "1.2.3" }
  const place = () => {
    const root = mkdtempSync(join(tmpdir(), "agent-skill-"))
    const skill = join(root, "SKILL.md")
    writeFileSync(skill, "---\nname: chat-cli\ndescription: chat\n---\n\nUse chat.\n")
    return { root, skill: pathToFileURL(skill), env: { HOME: join(root, "home"), HERMES_HOME: join(root, "hermes") } }
  }
  const noHermes = () => ({ status: null, error: new Error("ENOENT"), stdout: "" })

  it.each([
    ["none", []],
    ["codex", [".agents"]],
    ["gemini", [".agents"]],
    ["claude", [".claude"]],
    ["all", [".claude", ".agents"]],
  ] as const)("writes %s to its folders", (agent, folders) => {
    const { root, skill, env } = place()
    const { written } = installAgentSkill(app, skill, agent, { env, run: noHermes })
    expect(written).toEqual(folders.map((folder) => join(root, "home", folder, "skills", "chat-cli", "SKILL.md")))
  })

  it("**skips hermes with the reason** when Hermes is not installed, writing nothing", () => {
    const { root, skill, env } = place()
    const answer = installAgentSkill(app, skill, "hermes", { env, run: noHermes })
    expect(answer.written).toEqual([])
    expect(answer.skipped).toMatch(/Hermes is not installed/)
    expect(existsSync(join(root, "home", ".agents"))).toBe(false)
  })

  it("gives Hermes its own copy when its home exists and it cannot be asked", () => {
    const { root, skill, env } = place()
    mkdirSync(env.HERMES_HOME)
    const answer = installAgentSkill(app, skill, "hermes", { env, run: noHermes })
    expect(answer.hermes?.via).toBe("copy")
    expect(answer.written).toContain(join(root, "hermes", "skills", "chat-cli", "SKILL.md"))
  })
})
