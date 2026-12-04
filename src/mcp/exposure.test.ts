import { memoryKeyring } from "@wirecat/cli-base"
import { describeOptions, describeProgram, flatten, metaOf, optionMetaOf } from "@wirecat/cli-base/commands"
import { Command } from "commander"
import { describe, expect, it } from "vitest"
import { changesAuthorityAt } from "../cli/effects.js"
import { chatsCommand } from "../cli/messenger/chats-command.js"
import { modelCatalogueCommand } from "../cli/model-catalogue-command.js"
import { createProgram } from "../cli/program.js"
import { upgradeCommand } from "../cli/upgrade-command.js"
import { recordingsCommand } from "../recordings/rules-command.js"
import type { Level } from "../sends/permissions.js"
import { app, messenger, sharedProgram } from "../testing/shared-program.js"
import { toolsFromCommands } from "./agent.js"

const commands = () => describeProgram(createProgram(sharedProgram))
/** With `chats delete` and `chats clear`, which tg and max mount and the synthetic messenger does not. */
const withChatDeletion = () =>
  describeProgram(
    createProgram({
      app,
      commands: () =>
        sharedProgram
          .commands()
          .map((one) => (one.name() === "chats" ? chatsCommand({ ...messenger, chatDeletion: true }) : one)),
    }),
  )

describe("what the shared commands keep off MCP servers (NEED-1411, owner 2026-10-23)", () => {
  // `store reset` needs the global --yes, which an MCP call cannot pass: offered, it could only fail (SEC-193).
  // A whole chat or its history gone cannot be undone, and an ask level goes ahead over MCP (owner, 2026-11-14).
  it.each(["mcp", "complete", "bot auth", "bot mcp", "store reset", "chats delete", "chats clear", "schedule exec"])(
    "%s",
    (path) => {
      const found = flatten(withChatDeletion()).find((one) => one.path.join(" ") === path)

      expect(found, path).toBeDefined()
      expect(found?.mcp).toBe(false)
      for (const below of flatten(found?.commands ?? [])) expect(below.mcp, below.path.join(" ")).toBe(false)
    },
  )

  it.each([
    "attachments jobs status",
    "attachments move",
    "commands info",
    "config show",
    "doctor reports show",
    "guide",
    "models list",
    "replies status",
    "runs list",
    "search runs",
    "schedule list",
    "server status",
    "server logs",
    "skill show",
    "store export",
    "store info",
    "store jobs cancel",
  ])("**offers %s**: a read, or a write its own permission key limits", (path) => {
    expect(toolsFromCommands(commands(), { exclude: [["bot"]] }).map((tool) => tool.command)).toContain(path)
  })

  it.each([
    ["account devices end", "account.devices.end"],
    ["doctor reports create", "doctor.reports.create"],
    ["images models download", "images.models.download"],
    ["schedule run", "schedule.run"],
    ["server start", "server.start"],
    ["store restore", "store.restore"],
    ["store recover run", "store.recover.run"],
  ])("keeps %s discoverable when %s is denied", (path, key) => {
    const catalogue = (levels: Record<string, Level>) =>
      toolsFromCommands(withChatDeletion(), { exclude: [["bot"]], includeUnavailable: true, levels })
    const allowed = catalogue({}).find((tool) => tool.command === path)
    const denied = catalogue({ [key]: "deny" }).find((tool) => tool.command === path)
    expect(allowed?.availability?.()).toMatchObject({ available: true, permission: key, level: expect.any(String) })
    expect(denied?.availability?.()).toMatchObject({ available: false, permission: key })
  })

  it.each([
    "attachments jobs install",
    "config set",
    "flood clear",
    "recipients add",

    "replies add",
    "schedule command",
    "skill install",
    "store restore",
    "store recover run",
  ])("lists %s with its authority requirement", (path) => {
    const program = createProgram(sharedProgram)
    const listed = (levels: Record<string, Level>) =>
      toolsFromCommands(describeProgram(program), {
        exclude: [["bot"]],
        includeUnavailable: true,
        levels,
        authority: changesAuthorityAt(program),
      }).find((tool) => tool.command === path)
    const variants: Record<string, Level>[] = [{}, { mcp: "allow" }]
    for (const levels of variants)
      expect(listed(levels)?.availability?.()).toMatchObject({ available: false, permission: "mcp.authority" })
    expect(listed({ "mcp.authority": "allow" })?.availability?.()).toMatchObject({ available: true })
  })

  it("finite project scanning is offered through the same discoverable catalogue", () => {
    const document = commands()
    const scan = flatten(document).find((one) => one.path.join(" ") === "meetings projects scan")
    expect(scan?.mcp).not.toBe(false)
    expect(toolsFromCommands(document).some((tool) => tool.command === "meetings projects scan")).toBe(true)
  })

  it("upgrade", () => {
    expect(metaOf(upgradeCommand(app, "chat-cli", () => ({}) as never)).mcp).not.toBe(false)
  })

  it("**an agent never deletes for everyone**: `messages delete` is offered without --for-everyone", () => {
    const remove = toolsFromCommands(commands(), { exclude: [["bot"]] }).find(
      (tool) => tool.command === "messages delete",
    )

    expect(Object.keys(remove?.input.entries ?? {}).sort()).toEqual(["chat", "message"])
  })

  describe("**--from-app never reaches an agent** (owner 2026-12-04: MCP is the boundary)", () => {
    const fromApp = (command: Command): Command[] => [
      ...(command.options.some((option) => option.long === "--from-app") ? [command] : []),
      ...command.commands.flatMap(fromApp),
    ]
    const io = { env: () => ({}), keyring: memoryKeyring(), output: () => {}, diagnostic: () => {} }
    const mounted = (command: Command) => new Command("fixture").addCommand(command)
    // The owner's model settings and recordings are mounted only by wcat, not by the shared program.
    const roots = [
      createProgram(sharedProgram),
      mounted(modelCatalogueCommand(app, { kinds: ["text"], enrichment: true, ...io })),
      mounted(recordingsCommand(app, io)),
    ]
    const owners = roots.flatMap(fromApp)
    const pathOf = (command: Command): string[] =>
      command.parent?.parent ? [...pathOf(command.parent), command.name()] : [command.name()]

    it("is found on every owner-only group the shared program mounts", () => {
      const paths = owners.map((command) => pathOf(command).join(" "))
      for (const group of [
        "models ai",
        "models speech",
        "models chats",
        "models local-only",
        "models picture-reading",
        "notifications",
        "recordings",
      ])
        expect(
          paths.some((path) => path.startsWith(group)),
          group,
        ).toBe(true)
    })

    it("is hidden and marked off MCP on every command that takes it", () => {
      for (const command of owners) {
        const option = command.options.find((one) => one.long === "--from-app")
        expect(option?.hidden, pathOf(command).join(" ")).toBe(true)
        expect(option && optionMetaOf(option).mcp, pathOf(command).join(" ")).toBe(false)
      }
    })

    it("is in no tool's input, unavailable tools included", () => {
      const tools = roots.flatMap((root) => toolsFromCommands(describeProgram(root), { includeUnavailable: true }))
      const owned = new Set(owners.map((command) => pathOf(command).join(" ")))
      expect(tools.some((tool) => owned.has(tool.command))).toBe(true)
      for (const tool of tools) expect(Object.keys(tool.input.entries), tool.command).not.toContain("from_app")
    })

    it("is in neither the help nor `commands --json`", () => {
      for (const command of owners) {
        expect(command.helpInformation()).not.toContain("--from-app")
        expect(
          describeOptions(command)
            .map((option) => option.flags)
            .join(" "),
        ).not.toContain("--from-app")
      }
    })
  })

  it("**the personal catalogue is pinned**, so moving the personal server onto it changes nothing unseen", async () => {
    const listed = toolsFromCommands(commands(), { exclude: [["bot"]] })
      .map((tool) => `${tool.writes ? "write" : "read "} ${tool.command}`)
      .sort()

    await expect(`${listed.join("\n")}\n`).toMatchFileSnapshot("__snapshots__/personal-catalogue.snap")
  })
})
