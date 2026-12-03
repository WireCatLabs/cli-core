import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import { captureStreams } from "@wirecat/cli-base"
import { annotate } from "@wirecat/cli-base/commands"
import { Command } from "commander"
import { expect, it } from "vitest"
import { appDoctorCommand } from "./app-doctor-command.js"
import { commandsCommand } from "./commands-command.js"
import { NO_EFFECTS } from "./effects.js"
import { run } from "./program.js"
import { settingsFor } from "./settings.js"
import { skillCommand } from "./skill-command.js"

const app = {
  command: "files",
  appName: "files-cli",
  envPrefix: "FILES",
  description: "synthetic",
  version: "1.0.0",
  messenger: false as const,
}

const setup = () => {
  const root = mkdtempSync(join(tmpdir(), "skill-report-"))
  const home = join(root, "home")
  const env = { HOME: home, FILES_CONFIG_DIR: join(root, "config"), FILES_STATE_DIR: join(root, "state") }
  const skill = join(root, "SKILL.md")
  writeFileSync(skill, "---\nname: files-cli\n---\n")
  const put = (version: string) => {
    const path = join(home, ".claude", "skills", "files-cli", "SKILL.md")
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `---\nname: files-cli\nmetadata:\n  version: "${version}"\n---\n`)
  }
  const cli = async (...argv: string[]) => {
    const streams = captureStreams()
    const probe = annotate(new Command("probe"), { effects: NO_EFFECTS })
      .description("a synthetic command")
      .argument("<file>", "the file")
      .option("--size <size>", "how\n large")
    const commands = () => [
      appDoctorCommand(app, settingsFor(app)),
      skillCommand(app, pathToFileURL(skill)),
      commandsCommand(app),
      probe.action(() => {}),
    ]
    const code = await run(argv, { app, configuration: settingsFor(app), commands }, { streams, tty: false, env })
    return { code, out: streams.stdout.join(""), err: streams.stderr.join("\n") }
  }
  return { put, cli }
}

it("doctor reports a guide that is missing or old, with the command that fixes it, and nothing once it is current", async () => {
  const { put, cli } = setup()
  const missing = await cli("doctor", "--json")
  expect(missing.code).toBe(0)
  expect(JSON.parse(missing.out).item.skill.targets[0]).toMatchObject({ target: "claude", state: "missing" })
  expect(missing.err).toContain("the files-cli skill is not installed; run: files skill install")
  put("0.9.0")
  expect((await cli("doctor", "--json")).err).toContain("is older than this version")
  put("1.0.0")
  expect((await cli("doctor", "--json")).err).not.toContain("skill install")
})

it("commands info --brief gives one line per argument and flag, and the same lines in JSON", async () => {
  const { cli } = setup()
  const text = await cli("commands", "info", "probe", "--brief")
  expect(text.code, text.err).toBe(0)
  expect(text.out.trimEnd().split("\n")).toEqual([
    "probe [options] <file>",
    "  <file>  the file",
    "  --size <size>  how large",
  ])
  const json = JSON.parse((await cli("commands", "info", "probe", "--brief", "--json")).out)
  expect(json).toMatchObject({ path: ["probe"], lines: text.out.trimEnd().split("\n") })
})
