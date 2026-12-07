import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { captureStreams } from "@wirecat/cli-base"
import type { ManifestOperation } from "@wirecat/cli-base/codegen"
import { annotate } from "@wirecat/cli-base/commands"
import { hostFetch } from "@wirecat/cli-base/http"
import { Command } from "commander"
import { describe, expect, it } from "vitest"
import { maskArgv } from "../runs/run-context.js"
import { appMcpCommand } from "./app-mcp-command.js"
import { configCommand } from "./config-command.js"
import { outputFor } from "./context.js"
import { judgedTargets, NO_EFFECTS } from "./effects.js"
import { itemOf, renderAnswer } from "./envelope.js"
import { buildsWhole, detachedGroup, isUnbuilt, lazyCommand } from "./lazy-command.js"
import { commandPermissions, knownPermissionKeys } from "./permission-keys.js"
import { commandWords } from "./profile.js"
import { createProgram, type ProgramDefinition, programFor, run } from "./program.js"
import { serviceApiPaths, serviceApiPermissions } from "./service-api.js"
import type { ServiceApiManifest } from "./service-api-manifest.js"
import { settingsFor } from "./settings.js"
import { commandsCommand, serviceApiCommand } from "./shared-command-exports.js"
import { commandAt } from "./steps.js"

const app = {
  command: "crm",
  appName: "crm-cli",
  envPrefix: "CRM",
  description: "a CRM",
  version: "1.0.0",
  messenger: false,
}

type Operation = ManifestOperation & { group?: string }

const operation = (command: string, path: string, group?: string): Operation => ({
  id: command,
  command,
  ...(group ? { group } : {}),
  binding: { kind: "http", method: "GET", path },
  effect: "read",
  tags: [],
  parameters: [],
})

const manifest: ServiceApiManifest = {
  operations: [
    operation("contacts-list", "/contacts", "contacts"),
    operation("pages-list", "/pages", "pages"),
    operation("status", "/status"),
  ],
  servers: [{ url: "https://api.crm.test" }],
}

const configuration = settingsFor(app, { permissions: commandPermissions(serviceApiPermissions({ manifest })) })

const answering = (name: string) =>
  annotate(new Command(name), { effects: NO_EFFECTS }).action(function (this: Command) {
    renderAnswer(this, outputFor(this), itemOf({ ran: name }))
  })

// The api group as gthb mounts it: the generated operations, and one command of the CLI's own beside them.
const apiGroup = () =>
  serviceApiCommand({
    manifest,
    app,
    configuration,
    service: "CRM",
    fetch: () => hostFetch({ hosts: ["api.crm.test"], fetch: async () => Response.json({ ok: true }) }),
    schemas: async () => ({}),
    definitions: async () => ({}),
  }).addCommand(answering("graphql"))

const definitionOf = (lazy: boolean, paths = () => [...serviceApiPaths({ manifest }), ["api", "graphql"]]) => {
  const built = { count: 0 }
  const definition: ProgramDefinition = {
    app,
    configuration,
    commands: () => [
      lazy
        ? lazyCommand("api", {
            build: () => {
              built.count += 1
              return apiGroup()
            },
            paths,
          })
        : apiGroup(),
      new Command("notes").addCommand(answering("list")),
      configCommand(app, configuration),
      commandsCommand(app),
      appMcpCommand(app, configuration, { name: "CRM", untrusted: ["contact names"], permissionExample: "api=deny" }),
    ],
  }
  return { definition, built }
}

const TEMP = mkdtempSync(join(tmpdir(), "lazy-command-"))

const fixture = (saved: Record<string, string> = {}, lazy = true) => {
  // One folder for every fixture, so a refusal that names the config file reads the same in each.
  const root = join(TEMP, JSON.stringify(saved).replace(/\W/g, "_"))
  const env = { CRM_CONFIG_DIR: join(root, "config"), CRM_STATE_DIR: join(root, "state") }
  mkdirSync(env.CRM_CONFIG_DIR, { recursive: true })
  writeFileSync(join(env.CRM_CONFIG_DIR, "config.json"), JSON.stringify({ profiles: { work: { permissions: saved } } }))
  const { definition, built } = definitionOf(lazy)
  const cli = async (...args: string[]) => {
    const streams = captureStreams()
    const stdin = new PassThrough()
    stdin.end()
    const code = await run(args, definition, { streams, env, tty: false, stdin, stdout: new PassThrough() })
    const err = streams.stderr.join("")
    return {
      code,
      out: streams.stdout.join(""),
      error: err.includes('{"error"')
        ? (JSON.parse(err.slice(err.indexOf('{"error"'))).error as { code: string; message: string })
        : undefined,
    }
  }
  return { cli, built }
}

describe("a lazy top-level group", () => {
  it("is built only when the typed words name it, or need every command", async () => {
    const { cli, built } = fixture()
    expect(await cli("work", "notes", "list", "--json")).toMatchObject({ code: 0 })
    expect(built.count).toBe(0)
    expect(await cli("work", "api", "status", "--json")).toMatchObject({ code: 0 })
    expect(built.count).toBe(1)
    for (const words of [["--help"], ["work", "notes", "--help"], ["commands", "--json"], ["work", "nots", "list"]])
      await cli(...words)
    expect(built.count).toBe(5)
  })

  it("**lets a profile with an api key run every other command**, the api group unbuilt", async () => {
    const { cli, built } = fixture({ "api.list": "deny", "api.contacts.list": "deny", "api.graphql": "deny" })
    expect(await cli("work", "notes", "list", "--json")).toMatchObject({ code: 0 })
    expect(built.count).toBe(0)
    expect((await cli("work", "api", "contacts", "list", "--json")).error).toMatchObject({ code: "permission_error" })
  })

  it("knows the group's keys from its paths for a program that names no key source", () => {
    const { definition, built } = definitionOf(true)
    const program = programFor(definition, ["work", "notes", "list"])
    expect(knownPermissionKeys(program)).toEqual(knownPermissionKeys(createProgram(definitionOf(false).definition)))
    expect(built.count).toBe(0)
  })

  it("refuses an unknown or moved key with the very words a whole build gives", async () => {
    const keys: Record<string, string>[] = [
      { "api.contacts.lsit": "deny" },
      { "api.contacts-list": "deny" },
      { "api.nope": "allow" },
    ]
    for (const saved of keys) {
      const lazy = await fixture(saved).cli("work", "notes", "list", "--json")
      const whole = await fixture(saved, false).cli("work", "notes", "list", "--json")
      expect(lazy.error).toMatchObject({ code: "configuration_error" })
      expect(lazy.error).toEqual(whole.error)
    }
    const moved = await fixture({ "api.contacts-list": "deny" }).cli("work", "notes", "list", "--json")
    expect(moved.error?.message).toContain("rename it to permissions.api.contacts.list")
    const set = (lazy: boolean) =>
      fixture({}, lazy).cli("work", "config", "set", "permissions.api.contacts.lsit", "deny")
    expect((await set(true)).error?.message).toContain("the known ones there are api.contacts.list")
    expect((await set(true)).error).toEqual((await set(false)).error)
  })

  it("leaves `commands --json` as it was", async () => {
    const lazy = await fixture().cli("commands", "--json")
    expect(lazy.code).toBe(0)
    expect(lazy.out).toBe((await fixture({}, false).cli("commands", "--json")).out)
  })

  it("reaches every command it declares, and a step into it still finds its command", () => {
    const { definition } = definitionOf(true)
    for (const path of [...serviceApiPaths({ manifest }), ["api", "graphql"]]) {
      const program = programFor(definition, ["work", ...path])
      expect(commandAt(program, path.join(" ")), path.join(" ")).toBeDefined()
    }
    const unbuilt = programFor(definition, ["work", "notes", "list"])
    expect(commandAt(unbuilt, "api pages list")?.name()).toBe("list")
    expect(commandWords(unbuilt).has("api")).toBe(true)
  })

  it("judges a step into the unbuilt group as a whole build does", () => {
    const step = "api contacts list"
    const unbuilt = judgedTargets(programFor(definitionOf(true).definition, ["work", "notes", "list"]))
    expect(unbuilt(step)).toBeDefined()
    expect(unbuilt(step)).toEqual(judgedTargets(createProgram(definitionOf(false).definition))(step))
  })

  it("masks a stored run inside the unbuilt group as a whole build does", () => {
    const words = ["work", "api", "contacts", "list", "--json"]
    const unbuilt = programFor(definitionOf(true).definition, ["work", "doctor"])
    const open = (one: Command) => (isUnbuilt(one) ? detachedGroup(one) : one)
    expect(maskArgv(unbuilt, words, { open })).toEqual(maskArgv(createProgram(definitionOf(false).definition), words))
    expect(maskArgv(unbuilt, words, { open }).argv).toEqual(words)
  })

  it("refuses a group whose declared paths differ from what it builds, on a whole build", () => {
    const { definition } = definitionOf(true, () => serviceApiPaths({ manifest }))
    expect(() => createProgram(definition)).toThrow(/not declared api graphql/)
  })
})

describe("whether typed words need every command", () => {
  const known = ["notes", "api", "config"].map((name) => new Command(name))
  const valued = new Set(["--timeout"])
  it.each([
    [[], true],
    [["work"], true],
    [["work", "notes", "list"], false],
    [["--timeout", "5s", "work", "notes", "list"], false],
    [["work", "--json", "notes", "list"], false],
    [["notes", "list"], false],
    [["work", "nots", "list"], true],
    [["work", "notes", "list", "--help"], true],
    [["help", "notes"], true],
    [["work", "mcp", "serve"], true],
    [["work", "notes", "list", "--", "--help"], false],
  ])("%j → %s", (words, whole) => {
    expect(buildsWhole(words, known, valued)).toBe(whole)
  })
})
