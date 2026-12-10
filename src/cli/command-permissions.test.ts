import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { captureStreams } from "@wirecat/cli-base"
import { annotate, describeProgram } from "@wirecat/cli-base/commands"
import { Command } from "commander"
import { describe, expect, it, vi } from "vitest"
import { CRM_WRITE_DEFAULTS, CRM_WRITE_KEYS, crmAlsoChecks } from "../crm/index.js"
import { runCommandForAgent, toolsFromCommands } from "../mcp/agent.js"
import type { Level } from "../sends/permissions.js"
import { commandsCommand } from "./commands-command.js"
import { configCommand } from "./config-command.js"
import {
  destroysLocalData,
  FETCH,
  LOCAL_READ,
  LOCAL_WRITE,
  logsInOrOut,
  REMOTE_READ,
  REMOTE_WRITE,
  reachesOtherService,
} from "./effects.js"
import { commandPathKey, commandPermissions, knownPermissionKeys } from "./permission-keys.js"
import { createProgram, type ProgramDefinition, run } from "./program.js"
import { settingsFor } from "./settings.js"

const app = {
  command: "cal",
  appName: "cal-cli",
  envPrefix: "CAL",
  description: "a calendar",
  version: "1.0.0",
  messenger: false,
}

const fixture = (
  saved: Record<string, unknown> = {},
  defaults: Record<string, Level> = {},
  ownerOnly: Parameters<typeof configCommand>[2] = {},
  retired?: Record<string, string>,
) => {
  const root = mkdtempSync(join(tmpdir(), "command-permissions-"))
  const env = { CAL_CONFIG_DIR: root, CAL_STATE_DIR: join(root, "state"), MESSAGING_STORE: join(root, "w.db") }
  const file = join(root, "config.json")
  writeFileSync(file, JSON.stringify({ profiles: { work: { permissions: saved } } }))
  const called = vi.fn()
  const configuration = settingsFor(app, {
    permissions: {
      ...commandPermissions({
        extra: ["api.calendar.calendarList.list", "api.calendar.events.delete"],
        defaults: { "api.calendar.events.delete": "ask", ...defaults },
      }),
      ...(retired ? { retired } : {}),
    },
  })
  const definition: ProgramDefinition = {
    app,
    configuration,
    commands: () => [
      configCommand(app, configuration, ownerOnly),
      new Command("api")
        .addCommand(annotate(new Command("list").action(called), { effects: LOCAL_READ }))
        .addCommand(annotate(new Command("call").argument("<method>").action(called), { effects: REMOTE_WRITE })),
      new Command("events").addCommand(annotate(new Command("list").action(called), { effects: REMOTE_READ })),
    ],
  }
  const cal = async (...args: string[]) => {
    const streams = captureStreams()
    const code = await run(args, definition, { streams, env, tty: false })
    const failure = streams.stderr.join("\n")
    return {
      code,
      err: failure,
      error: failure.startsWith("{") ? (JSON.parse(failure).error as { code: string; message: string }) : undefined,
    }
  }
  const permissions = () => JSON.parse(readFileSync(file, "utf8")).profiles?.work?.permissions
  return { cal, called, definition, configuration, env, permissions }
}

describe("a CLI that declares its own permission keys", () => {
  it("**knows its command paths, their groups and its extra keys**, and none of a messenger's", () => {
    const { definition, configuration } = fixture()
    const known = knownPermissionKeys(createProgram(definition), configuration.permissions)
    for (const key of ["api", "api.call", "events.list", "api.calendar.calendarList.list", "mcp.authority"])
      expect(known.has(key)).toBe(true)
    for (const key of ["messages", "messages.send", "config", "chats.delete"]) expect(known.has(key)).toBe(false)
    expect(commandPathKey(["config", "set"])).toBeNull()
    expect(commandPathKey(["events", "list"])).toBe("events.list")
    expect(commandPathKey(["doctor", "reports", "create"])).toBe("doctor.reports.create")
    expect(commandPathKey(["doctor", "reports", "show"])).toBeNull()
  })

  it("**lets the owner sign in under readonly**, the profile's, setup's or this tool's writes switch: a sign-in is housekeeping", async () => {
    const { definition, env } = fixture()
    const signedIn = vi.fn()
    // REMOTE_WRITE, as cli-core's OAuth `session start` is annotated: the sign-in still runs with writes off.
    const session = new Command("session").addCommand(
      logsInOrOut(annotate(new Command("start").action(signedIn), { effects: REMOTE_WRITE })),
    )
    const withSession: ProgramDefinition = { ...definition, commands: () => [...definition.commands(), session] }
    const shared = mkdtempSync(join(tmpdir(), "command-permissions-shared-"))
    const signIn = async (saved: Record<string, Level>, setup?: object) => {
      writeFileSync(
        join(env.CAL_CONFIG_DIR, "config.json"),
        JSON.stringify({ profiles: { work: { permissions: saved } } }),
      )
      writeFileSync(join(shared, "config.json"), JSON.stringify(setup ? { setup } : {}))
      const streams = captureStreams()
      return run(["work", "session", "start", "--json"], withSession, {
        streams,
        env: { ...env, WIRECAT_CONFIG_DIR: shared },
        tty: false,
      })
    }
    expect(await signIn({ session: "readonly" })).toBe(0)
    expect(await signIn({}, { permissions: "readonly" })).toBe(0)
    expect(await signIn({}, { writes_off: ["cal"] })).toBe(0)
    expect(signedIn).toHaveBeenCalledTimes(3)
  })

  it("**saves a key that names a command or group, and refuses one that names none**, listing the ones beside it", async () => {
    const { cal, permissions } = fixture()
    expect((await cal("work", "config", "set", "permissions.api", "deny", "--json")).code).toBe(0)
    expect((await cal("work", "config", "set", "permissions.api.calendar.calendarList.list", "allow")).code).toBe(0)
    expect(permissions()).toEqual({ api: "deny", "api.calendar.calendarList.list": "allow" })

    const typo = await cal("work", "config", "set", "permissions.api.cal", "deny", "--json")
    expect(typo.error?.message).toMatch(
      /permissions\.api\.cal names no command — the known ones there are api\.calendar/,
    )
    const messenger = await cal("work", "config", "set", "permissions.messages.send", "deny", "--json")
    expect(messenger.error?.message).toMatch(/permissions\.messages\.send names no command/)
  })

  it("**refuses a denied command before it runs**, and a write under readonly, but not a read", async () => {
    const { cal, called } = fixture({ api: "deny", events: "readonly" })
    const denied = await cal("work", "api", "list", "--json")
    expect(denied.error).toMatchObject({
      code: "permission_error",
      message: expect.stringContaining("denies api.list"),
    })
    expect((await cal("work", "events", "list")).code).toBe(0)
    expect(called).toHaveBeenCalledTimes(1)
  })

  it("**a preview and discovery judge the command by its own key**", async () => {
    const { cal, called } = fixture({ "api.call": "readonly", "api.list": "deny" })
    const previewed = await cal("work", "api", "call", "x", "--dry-run", "--json")
    expect(previewed.error).toMatchObject({ code: "permission_error", details: { permission: "api.call" } })
    const streams = captureStreams()
    const { definition, env } = fixture({ "api.list": "deny" })
    await run(["work", "api", "call", "x", "--dry-run", "--json"], definition, { streams, env, tty: false })
    expect(JSON.parse(streams.stdout.join("")).item.permission).toEqual({ key: "api.call", level: "allow" })
    const listed = captureStreams()
    await run(
      ["work", "commands", "api", "--json"],
      { ...definition, commands: () => [...definition.commands(), commandsCommand(app)] },
      { streams: listed, env, tty: false },
    )
    const [list] = JSON.parse(listed.stdout.join("")).commands[0].commands
    expect(list.availability).toMatchObject({ available: false, permission: "api.list" })
    expect(called).not.toHaveBeenCalled()
  })

  it("**a refused write names its fix**: the owner's line with the real profile, a step never safe to run unasked", async () => {
    const { cal, env } = fixture({ "api.call": "readonly" })
    const level = await cal("work", "api", "call", "calendar.events.insert", "--json")
    expect((level.error as { details?: unknown } | undefined)?.details).toEqual({ permission: "api.call" })
    expect(level.error).toMatchObject({
      reason: "permission.level",
      message: expect.stringMatching(
        /the owner runs the fix .*an agent shows this line and does not run it; to allow it: cal work config set permissions\.api\.call allow$/,
      ),
      next: [
        expect.objectContaining({
          step: "permission.allow",
          command: "config set",
          args: { setting: "permissions.api.call", value: "allow" },
          safe_to_auto_execute: false,
        }),
      ],
    })

    const shared = mkdtempSync(join(tmpdir(), "command-permissions-shared-"))
    writeFileSync(join(shared, "config.json"), JSON.stringify({ setup: { writes_off: ["cal"] } }))
    writeFileSync(join(env.CAL_CONFIG_DIR, "config.json"), JSON.stringify({ profiles: { work: {} } }))
    const streams = captureStreams()
    const definition = fixture().definition
    await run(["work", "api", "call", "x", "--json"], definition, {
      streams,
      env: { ...env, WIRECAT_CONFIG_DIR: shared },
      tty: false,
    })
    expect(JSON.parse(streams.stderr.join("\n")).error).toMatchObject({
      reason: "permission.ceiling",
      message: expect.stringMatching(/WireCat writes are off for cal; .*; to turn them on: cal config set writes on$/),
      next: [expect.objectContaining({ args: { setting: "writes", value: "on" }, safe_to_auto_execute: false })],
    })
  })

  it("**lets readonly run what changes only this computer** (owner, 2026-12-08), but not a destroyed store or a write elsewhere", async () => {
    const { definition, env, called } = fixture({
      notes: "readonly",
      files: "readonly",
      store: "readonly",
      crm: "readonly",
    })
    const local = {
      ...definition,
      commands: () => [
        ...definition.commands(),
        commandsCommand(app),
        new Command("notes").addCommand(annotate(new Command("add").action(called), { effects: LOCAL_WRITE })),
        new Command("files").addCommand(
          annotate(new Command("download").option("--dir <dir>", "where").action(called), { effects: FETCH }),
        ),
        new Command("store").addCommand(
          destroysLocalData(annotate(new Command("reset").action(called), { effects: LOCAL_WRITE })),
        ),
        new Command("crm").addCommand(
          reachesOtherService(annotate(new Command("push").action(called), { effects: FETCH })),
        ),
      ],
    }
    const cal = async (...args: string[]) => {
      const streams = captureStreams()
      const code = await run(["work", ...args, "--json"], local, { streams, env, tty: false })
      return code === 0 ? JSON.parse(streams.stdout.join("") || "{}") : JSON.parse(streams.stderr.join("")).error
    }

    expect(await cal("notes", "add")).not.toHaveProperty("code")
    expect(await cal("files", "download", "--dir", env.CAL_STATE_DIR)).not.toHaveProperty("code")
    expect(called).toHaveBeenCalledTimes(2)
    expect(await cal("notes", "add", "--dry-run")).toMatchObject({ item: { permission: { level: "readonly" } } })
    expect(await cal("store", "reset")).toMatchObject({
      code: "permission_error",
      details: { permission: "store.reset" },
    })
    expect(await cal("crm", "push")).toMatchObject({ code: "permission_error", details: { permission: "crm.push" } })
    expect(called).toHaveBeenCalledTimes(2)
    expect(await cal("commands", "info", "notes", "add")).toMatchObject({
      permission: "notes.add",
      availability: { available: true, level: "readonly" },
    })
  })

  it("**refuses a write to the service under readonly**", async () => {
    const { cal, called } = fixture({ "api.call": "readonly" })
    const refused = await cal("work", "api", "call", "calendar.events.insert", "--json")
    expect(refused.error).toMatchObject({ code: "permission_error", message: expect.stringContaining("api.call") })
    expect(called).not.toHaveBeenCalled()
  })

  it("**counts a command that declares no effects as a write** under readonly and under the read-only lock", async () => {
    const { definition, env, called } = fixture({ sync: "readonly", events: "readonly" })
    const undeclared = { ...definition, commands: () => [...definition.commands(), new Command("sync").action(called)] }
    const cal = async (extra: NodeJS.ProcessEnv, ...args: string[]) => {
      const streams = captureStreams()
      const code = await run(args, undeclared, { streams, env: { ...env, ...extra }, tty: false })
      return { code, error: code === 0 ? undefined : JSON.parse(streams.stderr.join("")).error }
    }
    expect((await cal({}, "work", "sync", "--json")).error).toMatchObject({
      code: "permission_error",
      message: expect.stringContaining("does not let sync write (permissions.sync is readonly"),
    })
    expect((await cal({ CAL_READ_ONLY: "1" }, "work", "sync", "--json")).error?.message).toContain("it cannot run sync")
    expect(called).not.toHaveBeenCalled()
    expect((await cal({}, "work", "events", "list", "--json")).code).toBe(0)
    expect(called).toHaveBeenCalledTimes(1)
  })

  it("**refuses a write under the read-only lock**, whatever the profile allows", async () => {
    const { definition, env, called } = fixture({ api: "allow" })
    const streams = captureStreams()
    await run(["work", "api", "call", "x", "--json"], definition, { streams, env: { ...env, CAL_READ_ONLY: "1" } })
    expect(JSON.parse(streams.stderr.join("")).error).toMatchObject({
      code: "permission_error",
      reason: "access.denied",
    })
    expect(called).not.toHaveBeenCalled()
  })

  it("**a preview shows and judges every other key the real run checks**", async () => {
    const { definition, env } = fixture({ "api.calendar.events.delete": "deny" })
    const keyed = {
      ...definition,
      configuration: settingsFor(app, {
        permissions: commandPermissions({
          extra: ["api.calendar.calendarList.list", "api.calendar.events.delete"],
          alsoChecks: (path) => (path.join(" ") === "api call" ? ["api.calendar.calendarList.list"] : []),
        }),
      }),
    }
    const streams = captureStreams()
    expect(await run(["work", "api", "call", "x", "--dry-run", "--json"], keyed, { streams, env, tty: false })).toBe(0)
    expect(JSON.parse(streams.stdout.join("")).item.permission).toEqual({
      key: "api.call",
      level: "allow",
      also: [{ key: "api.calendar.calendarList.list", level: "allow" }],
    })
    const denied = {
      ...keyed,
      configuration: settingsFor(app, {
        permissions: commandPermissions({
          extra: ["api.calendar.calendarList.list", "api.calendar.events.delete"],
          alsoChecks: () => ["api.calendar.events.delete"],
        }),
      }),
    }
    const refused = captureStreams()
    await run(["work", "api", "call", "x", "--dry-run", "--json"], denied, { streams: refused, env, tty: false })
    expect(JSON.parse(refused.stderr.join("")).error).toMatchObject({
      code: "permission_error",
      details: { permission: "api.calendar.events.delete" },
    })
  })

  it("**a CRM write's preview names the keys its arguments may add**, and a denied one does not stop it", async () => {
    const { env } = fixture()
    const configuration = settingsFor(app, {
      permissions: commandPermissions({
        extra: [...CRM_WRITE_KEYS, "api.crm.deal.update"],
        defaults: CRM_WRITE_DEFAULTS,
        alsoChecks: crmAlsoChecks(() => ["api.crm.deal.update"]),
      }),
    })
    const definition: ProgramDefinition = {
      app,
      configuration,
      commands: () => [
        new Command("deals").addCommand(
          annotate(new Command("update").argument("<ref>").action(vi.fn()), { effects: REMOTE_WRITE }),
        ),
      ],
    }
    const streams = captureStreams()
    expect(await run(["work", "deals", "update", "deal:1", "--dry-run", "--json"], definition, { streams, env })).toBe(
      0,
    )
    expect(JSON.parse(streams.stdout.join("")).item.permission.also).toEqual([
      { key: "deals.move", level: "allow", when: "--stage" },
      { key: "deals.close", level: "allow", when: "a won or lost stage" },
      { key: "crm.assign-others", level: "deny", when: "--owner other than the sign-in's user" },
      { key: "api.crm.deal.update", level: "allow" },
    ])
  })

  it("**previews a write under the read-only lock** and sends nothing (WC-PERM-12)", async () => {
    const { definition, env, called } = fixture({ api: "allow" })
    const streams = captureStreams()
    const code = await run(["work", "api", "call", "x", "--dry-run", "--json"], definition, {
      streams,
      env: { ...env, CAL_READ_ONLY: "1" },
      tty: false,
    })
    expect(code).toBe(0)
    expect(JSON.parse(streams.stdout.join("")).item.permission).toMatchObject({ key: "api.call" })
    expect(called).not.toHaveBeenCalled()
  })

  it("**an MCP server's --permission takes the CLI's keys and only tightens**", async () => {
    const { definition, configuration, env, called } = fixture({ "api.call": "readonly" })
    const resolve = (...permission: string[]) => configuration.resolveSettings({ profile: "work", permission }, { env })
    expect(resolve("api=deny", "api.calendar.calendarList.list=readonly").permissions).toMatchObject({
      api: "deny",
      "api.calendar.calendarList.list": "readonly",
    })
    expect(() => resolve("api.call=allow")).toThrow(/would loosen api\.call from readonly/)
    expect(() => resolve("api.calendar.events.delete=allow")).toThrow(
      /would loosen api\.calendar\.events\.delete from ask/,
    )
    expect(() => resolve("api.call=maybe")).toThrow(/e\.g\. api=readonly/)

    const commands = describeProgram(createProgram(definition))
    const program = { commands, run: (argv: string[], given: object) => run(argv, definition, { ...given, env }) }
    const answer = await runCommandForAgent(
      program,
      ["events", "list"],
      {},
      { profile: "work", overrides: ["apx=deny"] },
    )
    expect(answer).toMatchObject({ error: { error: { message: "--permission (in a terminal) apx names no command" } } })
    expect(called).not.toHaveBeenCalled()
  })

  it("**a saved key that names no command stops every keyed command**, but `config unset` still removes it", async () => {
    const { cal, called, permissions } = fixture({ apx: "deny" })
    const refused = await cal("work", "events", "list", "--json")
    expect(refused.error).toMatchObject({ code: "configuration_error", message: expect.stringContaining("apx") })
    expect(called).not.toHaveBeenCalled()
    expect((await cal("work", "config", "unset", "permissions.apx")).code).toBe(0)
    expect(permissions()).toBeUndefined()
  })

  it("**a retired key only warns**, naming its unset; a typo and a new `config set` or `--permission` of it still refuse", async () => {
    const retired = { "sharing.notify": "sharing moved to calendars people add" }
    const { cal, called, permissions } = fixture({ "sharing.notify": "deny" }, {}, {}, retired)
    const listed = await cal("work", "events", "list")
    expect(listed.code).toBe(0)
    expect(called).toHaveBeenCalledOnce()
    expect(listed.err).toContain(
      "permissions.sharing.notify is ignored: sharing moved to calendars people add. " +
        "Remove it with `cal work config unset permissions.sharing.notify`",
    )
    expect((await cal("work", "events", "list", "--permission", "sharing.notify=deny", "--json")).error).toMatchObject({
      code: "validation_error",
    })
    expect((await cal("work", "config", "unset", "permissions.sharing.notify")).code).toBe(0)
    expect(permissions()).toBeUndefined()
    expect((await cal("work", "events", "list")).err).not.toContain("is ignored")
    expect((await cal("work", "config", "set", "permissions.sharing.notify", "deny")).code).not.toBe(0)

    const typo = fixture({ "sharing.notfy": "deny" }, {}, {}, retired)
    expect((await typo.cal("work", "events", "list", "--json")).error).toMatchObject({ code: "configuration_error" })
    expect(typo.called).not.toHaveBeenCalled()
  })

  it("**refuses retired keys passed to `commandPermissions`** at compile time, which would drop them", () => {
    // @ts-expect-error retired keys go beside what commandPermissions returns
    expect(commandPermissions({ retired: { "sharing.notify": "moved" } })).not.toHaveProperty("retired")
  })

  it("**over MCP, the read-only lock makes a write to the service unavailable**, and a read stays", async () => {
    const { definition, configuration, env, called } = fixture({ api: "allow" })
    const commands = describeProgram(createProgram(definition))
    const levels = () => configuration.resolveSettings({ profile: "work" }, { env }).permissions
    const permissions = configuration.permissions
    const tools = toolsFromCommands(commands, {
      includeUnavailable: true,
      levels: levels(),
      readOnly: true,
      permissions,
    })
    expect(tools.find((tool) => tool.command === "api call")?.availability?.()).toMatchObject({
      available: false,
      reason: "the read-only lock blocks this change",
    })
    expect(tools.find((tool) => tool.command === "events list")?.availability?.()).toMatchObject({ available: true })
    const offered = toolsFromCommands(commands, { levels: levels(), readOnly: true, permissions })
    expect(offered.map((tool) => tool.command)).not.toContain("api call")
    const program = { commands, run: (argv: string[], given: object) => run(argv, definition, { ...given, env }) }
    const answer = await runCommandForAgent(
      program,
      ["api", "call"],
      { method: "x" },
      {
        profile: "work",
        levels,
        readOnly: true,
        permissions,
      },
    )
    expect(answer).toMatchObject({ error: { error: { code: "permission_error" } } })
    expect(called).not.toHaveBeenCalled()
  })

  it("**over MCP, the CLI's own deny and readonly defaults hold**, as they do before a run", async () => {
    const { definition, configuration, env, called } = fixture({}, { "events.list": "deny", "api.call": "readonly" })
    const commands = describeProgram(createProgram(definition))
    const levels = () => configuration.resolveSettings({ profile: "work" }, { env }).permissions
    const permissions = configuration.permissions
    const tools = toolsFromCommands(commands, { includeUnavailable: true, levels: levels(), permissions })
    expect(tools.find((tool) => tool.command === "events list")?.availability?.()).toEqual({
      available: false,
      reason: "the profile denies events.list",
      permission: "events.list",
      level: "deny",
    })
    expect(tools.find((tool) => tool.command === "api call")?.availability?.()).toMatchObject({
      available: false,
      permission: "api.call",
    })
    expect(tools.find((tool) => tool.command === "api list")?.availability?.()).toMatchObject({ available: true })
    const program = { commands, run: (argv: string[], given: object) => run(argv, definition, { ...given, env }) }
    const answer = await runCommandForAgent(program, ["events", "list"], {}, { profile: "work", levels, permissions })
    expect(answer).toMatchObject({ error: { error: { code: "permission_error" } } })
    expect(called).not.toHaveBeenCalled()
  })

  it("**over MCP, a denied command is found unavailable and refused**", async () => {
    const { definition, configuration, env, called } = fixture({ api: "deny" })
    const commands = describeProgram(createProgram(definition))
    const levels = () => configuration.resolveSettings({ profile: "work" }, { env }).permissions
    const keyOf = configuration.permissions?.keyOf
    const tools = toolsFromCommands(commands, { includeUnavailable: true, levels: levels(), keyOf })
    expect(tools.find((tool) => tool.command === "api list")?.availability?.()).toEqual({
      available: false,
      reason: "the profile denies api.list",
      permission: "api.list",
      level: "deny",
    })
    expect(tools.find((tool) => tool.command === "events list")?.availability?.()).toMatchObject({ available: true })
    const program = { commands, run: (argv: string[], given: object) => run(argv, definition, { ...given, env }) }
    const answer = await runCommandForAgent(program, ["api", "list"], {}, { profile: "work", levels, keyOf })
    expect(answer).toMatchObject({ error: { error: { code: "permission_error" } } })
    expect(called).not.toHaveBeenCalled()
  })

  it("**deny on a key a command always also checks stops it** at the terminal and over MCP, a key with `when` never", async () => {
    const { definition, env, called } = fixture({ messages: "deny" })
    const permissions = commandPermissions({
      extra: ["messages", "api.calendar.events.delete"],
      alsoChecks: (path) =>
        path.join(" ") === "events list"
          ? ["messages"]
          : path.join(" ") === "api list"
            ? [{ key: "messages", when: "with --bodies" }]
            : [],
    })
    const configuration = settingsFor(app, { permissions })
    const keyed = { ...definition, configuration }
    const streams = captureStreams()
    expect(await run(["work", "events", "list", "--json"], keyed, { streams, env, tty: false })).not.toBe(0)
    expect(JSON.parse(streams.stderr.join("")).error).toMatchObject({
      code: "permission_error",
      message: expect.stringMatching(/denies messages .*cal work config set permissions\.messages allow/),
      details: { permission: "messages" },
    })
    expect(await run(["work", "api", "list"], keyed, { streams: captureStreams(), env, tty: false })).toBe(0)
    expect(called).toHaveBeenCalledTimes(1)

    const commands = describeProgram(createProgram(keyed))
    const levels = () => configuration.resolveSettings({ profile: "work" }, { env }).permissions
    const tools = toolsFromCommands(commands, { includeUnavailable: true, levels: levels(), permissions })
    expect(tools.find((tool) => tool.command === "events list")?.availability?.()).toEqual({
      available: false,
      reason: "the profile denies messages",
      permission: "messages",
      level: "deny",
    })
    expect(tools.find((tool) => tool.command === "api list")?.availability?.()).toMatchObject({ available: true })
    const program = { commands, run: (argv: string[], given: object) => run(argv, keyed, { ...given, env }) }
    const answer = await runCommandForAgent(
      program,
      ["events", "list"],
      {},
      {
        profile: "work",
        command: "cal",
        levels,
        permissions,
      },
    )
    expect(answer).toMatchObject({
      error: { error: { code: "permission_error", message: expect.stringContaining("denies messages") } },
    })
    expect(called).toHaveBeenCalledTimes(1)
  })

  it("**over MCP, an agent with mcp.authority cannot change the settings the CLI keeps for its owner**", async () => {
    const ownerOnly = { ownerOnly: { settings: ["limit"], permissions: ["api.call"] } }
    const { definition, configuration, env, permissions, cal } = fixture({ "mcp.authority": "allow" }, {}, ownerOnly)
    const commands = describeProgram(createProgram(definition))
    const levels = () => configuration.resolveSettings({ profile: "work" }, { env }).permissions
    const program = { commands, run: (argv: string[], given: object) => run(argv, definition, { ...given, env }) }
    const set = (setting: string, value: string) =>
      runCommandForAgent(program, ["config", "set"], { setting, value }, { profile: "work", levels })
    for (const [setting, value, named] of [
      ["limit", "5", "limit"],
      ["permissions.api.call", "allow", "permissions.api.call"],
      ["permissions.api.call.x", "allow", "permissions.api.call"],
      ["permissions", '{"api.call":"allow"}', "permissions.api.call"],
    ] as const)
      expect(await set(setting, value)).toMatchObject({
        error: { error: { code: "permission_error", message: expect.stringContaining(`cannot change ${named}`) } },
      })
    expect(await set("permissions.events.list", "deny")).not.toHaveProperty("error")
    expect(permissions()).toEqual({ "mcp.authority": "allow", "events.list": "deny" })
    expect((await cal("work", "config", "set", "permissions.api.call", "allow")).code).toBe(0)
  })
})
