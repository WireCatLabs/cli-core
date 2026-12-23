import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, join, relative } from "node:path"
import { captureStreams, errorObjectOf, NOT_ALLOWED, renderError } from "@wirecat/cli-base"
import { logRecordSchema } from "@wirecat/cli-base/standards"
import { Command } from "commander"
import * as v from "valibot"
import { describe, expect, it, vi } from "vitest"
import { backfillSchedule } from "../../background/backfill.js"
import {
  AGENT_INPUT_MAX_CHARS,
  type AgentInput,
  lastRun,
  runSchedule,
  type Schedule,
  scheduleFile,
} from "../../background/schedules.js"
import { type Ran, type ServerSystem, thisMachine } from "../../background/system.js"
import type { Chat } from "../../domain/models.js"
import { scheduledJob } from "../../entities/index.js"
import { withLocalTimes } from "../../entities/local-times.js"
import type { MailWaiting } from "../../mail/marks.js"
import type { MessengerAdapter } from "../../ports/messenger.js"
import { pickChat } from "../../resolve.js"
import { openStore } from "../../store/store.js"
import { type BaseEnvironment, baseContext, provide } from "../context.js"
import type { Messenger } from "../messenger/context.js"
import { scheduleCommand } from "../messenger/schedule-command.js"
import { run } from "../program.js"
import { settingsFor } from "../settings.js"
import { agentSchedule, type ScheduleLimits, scheduleCommandFor, scheduleLimitsOf } from "./schedule-command.js"

const app = { command: "chat", appName: "chat-cli", envPrefix: "CHAT", description: "A test", version: "1.0.0" }
const messenger: Messenger = {
  app,
  provider: "chat",
  resolveSettings: settingsFor(app).resolveSettings,
  connect: async () => ({}) as MessengerAdapter,
  chatArgument: "a chat",
}

const setup = () => {
  const root = mkdtempSync(join(tmpdir(), "schedule-"))
  const bin = join(root, "bin")
  mkdirSync(bin)
  for (const name of ["claude", "codex"]) {
    writeFileSync(join(bin, name), "#!/bin/sh\n")
    chmodSync(join(bin, name), 0o755)
  }
  const env = {
    HOME: join(root, "home"),
    XDG_CONFIG_HOME: join(root, "home", ".config"),
    CHAT_STATE_DIR: join(root, "state"),
    MESSAGING_STORE: join(root, "m.db"),
    CHAT_API_HASH: "never-in-a-schedule",
    PATH: bin,
  }
  return { root, env }
}

const machine = (platform: NodeJS.Platform, entry = ["/opt/node", "/opt/chat/bin/chat.js"]) => {
  const ran: { argv: string[]; env: NodeJS.ProcessEnv }[] = []
  const system: ServerSystem = {
    platform,
    uid: 501,
    entry,
    run: async (argv, env): Promise<Ran> => {
      ran.push({ argv, env })
      return { code: 0, stdout: "", stderr: "" }
    },
    spawn: () => 0,
    pause: async () => {},
  }
  return { system, ran }
}

const call = async (argv: string[], env: NodeJS.ProcessEnv, system: ServerSystem) => {
  const streams = captureStreams()
  const code = await run(
    [...(env.CHAT_PROFILE ? [] : ["default"]), "schedule", ...argv],
    { app, commands: () => [scheduleCommand(messenger)] },
    { streams, env, system },
  )
  return { code, out: streams.stdout.join(""), err: streams.stderr.join("") }
}

it("**leaves no schedule behind when its timer cannot be turned on**, and keeps one it was to replace", async () => {
  const { env } = setup()
  const file = join(env.CHAT_STATE_DIR, "schedules", "sync", "schedule.json")
  const units = join(env.XDG_CONFIG_HOME, "systemd", "user")
  const add = (system: ServerSystem, every: string) =>
    call(["command", "sync", "--every", every, "--json", "--", "messages", "list", "42"], env, system)
  const { system } = machine("linux")
  const broken: ServerSystem = {
    ...system,
    run: async (argv) =>
      argv.includes("enable")
        ? { code: 1, stdout: "", stderr: "Failed to connect to bus" }
        : { code: 0, stdout: "", stderr: "" },
  }

  expect((await add(broken, "15m")).code).not.toBe(0)
  expect(existsSync(file)).toBe(false)
  expect(existsSync(join(units, "chat-schedule-sync.timer"))).toBe(false)

  expect((await add(system, "15m")).code).toBe(0)
  expect((await add(broken, "30m")).code).not.toBe(0)
  expect(existsSync(file)).toBe(true)
})

describe("the schedule agent prompt example", () => {
  const exampleFor = (identity: typeof app & { messenger?: boolean }) => {
    const command = scheduleCommandFor({ app: identity, context: () => ({}) as never })
    return command.commands.find((sub) => sub.name() === "agent")?.registeredArguments[2]?.description
  }

  it("points a messenger at the follow-ups skill", () => {
    expect(exampleFor(app)).toContain("chat skill show follow-ups")
  })

  it("gives a CLI without that skill a command every CLI has", () => {
    const example = exampleFor({ ...app, command: "b24", messenger: false })
    expect(example).not.toContain("follow-ups")
    expect(example).toContain("b24 doctor")
  })
})

describe("the schedule command help", () => {
  const helpOf = (identity: typeof app & { messenger?: boolean }) => {
    const command = scheduleCommandFor({ app: identity, context: () => ({}) as never })
    const sub = command.commands.find((one) => one.name() === "command")
    return `${sub?.description()} ${sub?.registeredArguments[1]?.description}`
  }

  it("names a messenger's chats", () => {
    expect(helpOf(app)).toContain("-- messages list <chat>")
  })

  it("leaves chats and messages out for a CLI that is not a messenger", () => {
    const help = helpOf({ ...app, command: "b24", messenger: false })
    expect(help).toContain("e.g. -- doctor")
    expect(help).not.toMatch(/chat|messages/)
  })
})

describe("a CLI that is not a messenger", () => {
  it("adds and lists a schedule through the host's own context", async () => {
    const { env } = setup()
    const { system, ran } = machine("linux")
    const resolveSettings = settingsFor(app).resolveSettings
    const host = {
      app,
      context: (command: Command) => {
        const base = baseContext(command, resolveSettings)
        return { ...base, profile: base.settings.profile }
      },
    }
    const streams = captureStreams()
    const code = await run(
      ["default", "schedule", "command", "sync", "--every", "5m", "--", "sync", "--json"],
      { app, commands: () => [scheduleCommandFor(host)] },
      { streams, env, system },
    )
    expect(code, streams.stderr.join("")).toBe(0)
    expect(ran.length).toBeGreaterThan(0)
    const file = scheduleFile(env.CHAT_STATE_DIR, "sync")
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
      argv: ["sync", "--json"],
      when: { every: 5 },
      environment: { CHAT_PROFILE: "default" },
    })
  })
})

describe.runIf(process.platform !== "win32")("an agent that may run another CLI", () => {
  const mail = { command: "mail", appName: "mail-cli", envPrefix: "MAIL" }
  const add = async (harness: string) => {
    const { env, root } = setup()
    const mailEnv = { ...env, MAIL_STATE_DIR: join(root, "mail-state"), MAIL_CONFIG_DIR: join(root, "mail-config") }
    const resolveSettings = settingsFor(app).resolveSettings
    const host = {
      app,
      agentRuns: [mail],
      context: (command: Command) => {
        const base = baseContext(command, resolveSettings)
        return { ...base, profile: base.settings.profile }
      },
    }
    const streams = captureStreams()
    const code = await run(
      ["default", "schedule", "agent", "triage", harness, "sort the mail", "--at", "08:30"],
      { app, commands: () => [scheduleCommandFor(host)] },
      { streams, env: mailEnv, system: machine("linux").system },
    )
    expect(code, streams.stderr.join("")).toBe(0)
    return { root, file: scheduleFile(env.CHAT_STATE_DIR, "triage") }
  }

  it("lets claude run both CLIs and nothing else", async () => {
    const { file } = await add("claude")
    const { argv } = JSON.parse(readFileSync(file, "utf8")) as Schedule
    expect(argv.slice(argv.indexOf("--allowedTools"), argv.indexOf("--no-session-persistence"))).toEqual([
      "--allowedTools",
      "Bash(chat:*)",
      "Bash(mail:*)",
    ])
  })

  it("runs the agent with the other CLI locked read-only and told it runs from a schedule", async () => {
    const { env } = setup()
    const { system } = machine("linux", [process.execPath])
    const file = scheduleFile(env.CHAT_STATE_DIR, "triage")
    mkdirSync(join(file, ".."), { recursive: true })
    const script = "console.log(process.env.CHAT_READ_ONLY, process.env.MAIL_READ_ONLY, process.env.MAIL_SCHEDULED)"
    writeFileSync(
      file,
      JSON.stringify({
        name: "triage",
        kind: "agent",
        argv: [process.execPath, "-e", script],
        when: { daily: "08:30" },
        environment: { CHAT_PROFILE: "work", MAIL_READ_ONLY: "0" },
        createdAt: "",
      }),
    )
    const last = await runSchedule(app, system, env, file, { agentRuns: [mail] })
    expect(last.exitCode).toBe(0)
    expect(readFileSync(join(file, "..", "latest.md"), "utf8")).toBe("1 1 triage\n")
  })

  it("**records each run as schedule.finished or schedule.failed**, only in a store that exists", async () => {
    const { env } = setup()
    const { system } = machine("linux", [process.execPath])
    const file = scheduleFile(env.CHAT_STATE_DIR, "triage")
    mkdirSync(join(file, ".."), { recursive: true })
    const write = (code: number) =>
      writeFileSync(
        file,
        JSON.stringify({
          name: "triage",
          kind: "agent",
          argv: [process.execPath, "-e", `console.log("done"); process.exit(${code})`],
          when: { daily: "08:30" },
          environment: { CHAT_PROFILE: "work" },
          createdAt: "",
        }),
      )
    write(0)
    await runSchedule(app, system, env, file)
    expect(existsSync(env.MESSAGING_STORE)).toBe(false)

    await (await openStore({ path: env.MESSAGING_STORE })).close()
    await runSchedule(app, system, env, file)
    write(3)
    await runSchedule(app, system, env, file)
    const store = await openStore({ path: env.MESSAGING_STORE })
    try {
      const { items: events } = await store.systemEvents.list()
      expect(events.map(({ type, tool, profile, subject, data }) => ({ type, tool, profile, subject, data }))).toEqual([
        {
          type: "schedule.finished",
          tool: "chat",
          profile: "work",
          subject: "schedule:triage",
          data: { schedule: "triage", exit: 0, ms: expect.any(Number) },
        },
        {
          type: "schedule.failed",
          tool: "chat",
          profile: "work",
          subject: "schedule:triage",
          data: { schedule: "triage", exit: 3, ms: expect.any(Number) },
        },
      ])
    } finally {
      await store.close()
    }
  })

  describe("agent input", () => {
    const agentFile = (env: NodeJS.ProcessEnv) => {
      const file = scheduleFile(env.CHAT_STATE_DIR ?? "", "triage")
      mkdirSync(join(file, ".."), { recursive: true })
      const script = "process.stdin.on('data', (chunk) => process.stdout.write(chunk))"
      writeFileSync(
        file,
        JSON.stringify({
          name: "triage",
          kind: "agent",
          argv: [process.execPath, "-e", script],
          when: { daily: "08:30" },
          environment: {},
          createdAt: "",
        }),
      )
      return file
    }

    it("hands what the host reads to the agent on its stdin, each read run through this CLI", async () => {
      const { env } = setup()
      const { system, ran } = machine("linux", ["/opt/node", "/opt/chat/bin/chat.js"])
      const file = agentFile(env)
      const agentInput: AgentInput = async (_schedule, runOne) => runOne(["skill", "show", "x"])
      system.run = async (argv, runEnv) => {
        ran.push({ argv, env: runEnv })
        return { code: 0, stdout: "prepared\n", stderr: "" }
      }
      const last = await runSchedule(app, system, env, file, { agentInput })
      expect(last.exitCode).toBe(0)
      expect(readFileSync(join(file, "..", "latest.md"), "utf8")).toBe("prepared\n")
      expect(ran[0]?.argv).toEqual(["/opt/node", "/opt/chat/bin/chat.js", "skill", "show", "x"])
      expect(ran[0]?.env.CHAT_READ_ONLY).toBe("1")
    })

    it("cuts an input over the cap", async () => {
      const { env } = setup()
      const { system } = machine("linux")
      const file = agentFile(env)
      await runSchedule(app, system, env, file, { agentInput: async () => "x".repeat(AGENT_INPUT_MAX_CHARS + 10) })
      const given = readFileSync(join(file, "..", "latest.md"), "utf8")
      expect(given).toContain("[input cut at")
      expect(given.length).toBeLessThan(AGENT_INPUT_MAX_CHARS + 200)
    })

    it("leaves out a timed mail-gated run whose input is the last good run's, and runs on new input", async () => {
      const { env } = setup()
      const { system } = machine("linux")
      const file = agentFile(env)
      const schedule = JSON.parse(readFileSync(file, "utf8")) as Schedule
      const starts = join(file, "..", "starts")
      const script = `require("fs").appendFileSync(${JSON.stringify(starts)}, "x"); process.stdin.resume()`
      writeFileSync(
        file,
        JSON.stringify({ ...schedule, onNewMail: "mail-triage", argv: [process.execPath, "-e", script] }),
      )
      let input = "key: mail-triage:1-r1"
      const timed = { agentInput: async () => input, skipRepeatedInput: true }

      expect((await runSchedule(app, system, env, file, timed)).inputHash).toMatch(/^[0-9a-f]{64}$/)
      const skipped = await runSchedule(app, system, env, file, timed)
      expect(skipped.skipped).toMatchObject({ reason: "mail.same-input" })
      expect(readFileSync(starts, "utf8")).toBe("x")

      await runSchedule(app, system, env, file, { agentInput: timed.agentInput })
      expect(readFileSync(starts, "utf8")).toBe("xx")

      input = "key: mail-triage:2-r1"
      const next = await runSchedule(app, system, env, file, timed)
      expect(readFileSync(starts, "utf8")).toBe("xxx")
      expect(next.skipped).toBeUndefined()
    })

    it("starts the agent without input when the host's read fails", async () => {
      const { env } = setup()
      const { system } = machine("linux")
      const file = agentFile(env)
      const last = await runSchedule(app, system, env, file, {
        agentInput: async () => {
          throw new Error("no store")
        },
      })
      expect(last.exitCode).toBe(0)
      expect(readFileSync(join(file, "..", "latest.md"), "utf8")).toBe("")
    })
  })
})

// Unit text for Linux and macOS holds POSIX paths; on Windows the real timer is checked by schedules.os.test.ts.
const posix = process.platform !== "win32"

describe.runIf(posix)("schedule on Linux", () => {
  it("narrows stored schedules by name and kind without touching a timer", async () => {
    const { env } = setup()
    const { system, ran } = machine("linux")
    for (const [name, kind] of [
      ["sync", "command"],
      ["brief", "agent"],
    ]) {
      const file = scheduleFile(env.CHAT_STATE_DIR, name as string)
      mkdirSync(join(file, ".."), { recursive: true })
      writeFileSync(
        file,
        JSON.stringify({
          name,
          kind,
          argv: kind === "agent" ? ["/usr/bin/claude", "-p", "brief me"] : ["doctor"],
          when: { every: 60 },
          environment: {},
          createdAt: "2026-10-01T00:00:00Z",
        }),
      )
    }
    const result = await call(["list", "kind:agent name:brief", "--json"], env, system)
    expect(result.code, result.err).toBe(0)
    expect(JSON.parse(result.out).items).toEqual([
      {
        name: "brief",
        kind: "agent",
        when: "every 1h",
        notify: "failures",
        last: null,
        harness: "claude",
        reports_cost: true,
        spent_today_usd: 0,
        max_cost_usd: null,
        max_cost_per_day_usd: 5,
      },
    ])
    const refused = await call(["list", "kind:agent OR kind:command", "--json"], env, system)
    expect(refused.code).toBe(2)
    expect(ran).toEqual([])
  })

  it("keeps the credential storage it was made with, from the variable or the option", async () => {
    const { system } = machine("linux")
    const stored = async (env: NodeJS.ProcessEnv, argv: string[]) => {
      expect(
        (await call(["command", "sync", "--every", "15m", ...argv, "--", "chats", "list"], env, system)).code,
      ).toBe(0)
      return (JSON.parse(readFileSync(scheduleFile(env.CHAT_STATE_DIR as string, "sync"), "utf8")) as Schedule)
        .environment
    }

    expect(await stored({ ...setup().env, WIRECAT_CREDENTIAL_STORAGE: "keyring" }, [])).toMatchObject({
      WIRECAT_CREDENTIAL_STORAGE: "keyring",
    })
    expect(await stored(setup().env, ["--credential-storage", "file"])).toMatchObject({
      WIRECAT_CREDENTIAL_STORAGE: "file",
    })
    expect(await stored(setup().env, [])).not.toHaveProperty("WIRECAT_CREDENTIAL_STORAGE")
  })

  it("writes a oneshot service and a timer that run `schedule exec <file>`, lists it, and removes both", async () => {
    const { env } = setup()
    const { system, ran } = machine("linux")
    const added = await call(
      ["command", "sync", "--every", "15m", "--", "messages", "list", "42", "--limit", "50"],
      env,
      system,
    )
    expect(added.code).toBe(0)

    const file = scheduleFile(env.CHAT_STATE_DIR, "sync")
    const schedule = JSON.parse(readFileSync(file, "utf8")) as Schedule
    expect(schedule).toMatchObject({
      kind: "command",
      argv: ["messages", "list", "42", "--limit", "50"],
      when: { every: 15 },
    })
    expect(schedule.environment).toMatchObject({
      CHAT_PROFILE: "default",
      CHAT_STATE_DIR: env.CHAT_STATE_DIR,
      PATH: env.PATH,
    })
    expect(JSON.stringify(schedule)).not.toContain("never-in-a-schedule")
    expect(schedule.environment).not.toHaveProperty("CHAT_READ_ONLY")

    const units = join(env.XDG_CONFIG_HOME, "systemd", "user")
    expect(readFileSync(join(units, "chat-schedule-sync.service"), "utf8")).toContain(
      `ExecStart="/opt/node" "/opt/chat/bin/chat.js" "schedule" "exec" "${file}"`,
    )
    expect(readFileSync(join(units, "chat-schedule-sync.timer"), "utf8")).toContain("OnUnitInactiveSec=15min")
    expect(ran.map(({ argv }) => argv.join(" "))).toEqual([
      "systemctl --user daemon-reload",
      "systemctl --user enable --now chat-schedule-sync.timer",
    ])

    const replaced = await call(
      ["command", "sync", "--every", "15m", "--json", "--", "messages", "list", "42", "--limit", "50"],
      env,
      system,
    )
    expect(JSON.parse(replaced.out).item).toMatchObject({
      name: "sync",
      created_at: expect.any(String),
      replaced: true,
      environment: { CHAT_PROFILE: "default" },
    })

    const listed = JSON.parse((await call(["list", "--json"], env, system)).out)
    expect(listed.items).toEqual([{ name: "sync", kind: "command", notify: "always", when: "every 15m", last: null }])

    expect((await call(["remove", "sync"], env, system)).code).toBe(0)
    expect(existsSync(join(units, "chat-schedule-sync.timer"))).toBe(false)
    expect(existsSync(file)).toBe(false)
  })

  it("**names Node by the owner's stable link, not nvm's versioned folder**, and alerts on failure when the owner set that up", async () => {
    const { env } = setup()
    const nodeHome = dirname(dirname(realpathSync(process.execPath)))
    const link = join(env.HOME, ".local", "share", "wirecat", "node")
    mkdirSync(dirname(link), { recursive: true })
    symlinkSync(nodeHome, link)
    const units = join(env.XDG_CONFIG_HOME, "systemd", "user")
    mkdirSync(units, { recursive: true })
    writeFileSync(join(units, "wirecat-alert@.service"), "[Service]\nType=oneshot\n")
    const system = { ...thisMachine(env.HOME), run: machine("linux").system.run }
    const path = [env.PATH, join(nodeHome, "bin")].join(delimiter)

    const added = await call(
      ["command", "sync", "--every", "15m", "--", "messages", "list", "42"],
      { ...env, PATH: path },
      system,
    )

    expect(added.code).toBe(0)
    const service = readFileSync(join(units, "chat-schedule-sync.service"), "utf8")
    expect(service).toContain(`ExecStart="${join(link, "bin", "node")}" `)
    expect(service).not.toContain(nodeHome)
    expect(service).toContain("OnFailure=wirecat-alert@%n.service")
    const saved = JSON.parse(readFileSync(scheduleFile(env.CHAT_STATE_DIR, "sync"), "utf8")) as Schedule
    expect(saved.environment.PATH).toBe([env.PATH, join(link, "bin")].join(delimiter))
  })

  it("keeps Node's own path and names no alert when the owner has neither the link nor the alert unit", async () => {
    const { env } = setup()
    const system = { ...thisMachine(env.HOME), run: machine("linux").system.run }

    expect((await call(["command", "sync", "--every", "15m", "--", "messages", "list", "42"], env, system)).code).toBe(
      0,
    )

    const service = readFileSync(join(env.XDG_CONFIG_HOME, "systemd", "user", "chat-schedule-sync.service"), "utf8")
    expect(service).toContain(`ExecStart="${process.execPath}" `)
    expect(service).not.toContain("OnFailure=")
  })

  it("saves PATH without its relative folders, which `schedule exec` refuses (pnpm puts ./node_modules/.bin there)", async () => {
    const { env } = setup()
    const { system } = machine("linux")
    const path = ["./node_modules/.bin", env.PATH, "bin"].join(delimiter)

    expect(
      (
        await call(
          ["command", "sync", "--every", "15m", "--", "messages", "list", "42"],
          { ...env, PATH: path },
          system,
        )
      ).code,
    ).toBe(0)

    const saved = JSON.parse(readFileSync(scheduleFile(env.CHAT_STATE_DIR, "sync"), "utf8")) as Schedule
    expect(saved.environment.PATH).toBe(env.PATH)
  })

  it("puts a daily run on the calendar and catches up after sleep", async () => {
    const { env } = setup()
    await call(["command", "morning", "--at", "08:30", "--", "review", "--new"], env, machine("linux").system)
    const timer = readFileSync(join(env.XDG_CONFIG_HOME, "systemd", "user", "chat-schedule-morning.timer"), "utf8")
    expect(timer).toContain("OnCalendar=*-*-* 08:30:00")
    expect(timer).toContain("Persistent=true")
  })

  it("puts a weekly run on its weekday, and lists it so", async () => {
    const { env } = setup()
    const { system } = machine("linux")
    await call(["command", "week", "--at", "Monday 09:00", "--", "review", "--new"], env, system)
    const timer = readFileSync(join(env.XDG_CONFIG_HOME, "systemd", "user", "chat-schedule-week.timer"), "utf8")
    expect(timer).toContain("OnCalendar=Mon *-*-* 09:00:00")
    const listed = JSON.parse((await call(["list", "--json"], env, system)).out)
    expect(listed.items[0]).toMatchObject({ name: "week", when: "weekly on Mon at 09:00" })
  })

  it("refuses a weekly --at with --every, a word that is no weekday, or no time", async () => {
    const { env } = setup()
    const { system } = machine("linux")
    const every = await call(["command", "w", "--at", "mon 09:00", "--every", "1d", "--", "review"], env, system)
    expect(every.err).toContain("runs once a week")
    const odd = await call(["command", "w", "--at", "someday 09:00", "--", "review"], env, system)
    expect(odd.err).toContain("--at takes a weekday")
    const bare = await call(["command", "w", "--at", "mon", "--", "review"], env, system)
    expect(bare.err).toContain("--at takes HH:MM")
  })

  it("puts several times of a day on one timer, and lists them so", async () => {
    const { env } = setup()
    const { system } = machine("linux")
    const added = await call(
      ["command", "twice", "--at", "18:00", "--at", "08:30", "--json", "--", "review"],
      env,
      system,
    )
    expect(JSON.parse(added.out).item.when).toEqual({ calendar: [{ at: "08:30" }, { at: "18:00" }] })
    const timer = readFileSync(join(env.XDG_CONFIG_HOME, "systemd", "user", "chat-schedule-twice.timer"), "utf8")
    expect(timer).toContain("OnCalendar=*-*-* 08:30:00\nOnCalendar=*-*-* 18:00:00\nPersistent=true")
    const listed = JSON.parse((await call(["list", "--json"], env, system)).out)
    expect(listed.items[0]).toMatchObject({ name: "twice", when: "daily at 08:30, 18:00" })
  })

  it("puts several weekdays on one timer, from one --at or several", async () => {
    const { env } = setup()
    const { system } = machine("linux")
    await call(["command", "week", "--at", "mon,fri 09:00", "--at", "wed 09:00", "--", "review"], env, system)
    const timer = readFileSync(join(env.XDG_CONFIG_HOME, "systemd", "user", "chat-schedule-week.timer"), "utf8")
    expect(timer.match(/^OnCalendar=.*$/gm)).toEqual([
      "OnCalendar=Mon *-*-* 09:00:00",
      "OnCalendar=Wed *-*-* 09:00:00",
      "OnCalendar=Fri *-*-* 09:00:00",
    ])
    const listed = JSON.parse((await call(["list", "--json"], env, system)).out)
    expect(listed.items[0]).toMatchObject({ when: "weekly on Mon, Wed, Fri at 09:00" })
  })

  it("keeps one --at in the shape schedules were saved in before, and the same --at twice as one", async () => {
    const { env } = setup()
    const { system } = machine("linux")
    const once = await call(["command", "one", "--at", "08:30", "--at", "08:30", "--json", "--", "review"], env, system)
    expect(JSON.parse(once.out).item.when).toEqual({ daily: "08:30" })
  })

  it("refuses several times with --every or --at-time", async () => {
    const { env } = setup()
    const { system } = machine("linux")
    const every = await call(
      ["command", "w", "--at", "08:30", "--at", "18:00", "--every", "1d", "--", "r"],
      env,
      system,
    )
    expect(every.err).toContain("leave out --every")
    const atTime = await call(["command", "w", "--at", "08:30", "--at-time", "2h", "--", "r"], env, system)
    expect(atTime.err).toContain("say when")
    const dateAlone = await call(["command", "w", "--at-time", "2099-11-20", "--", "r"], env, system)
    expect(dateAlone.err).toContain("--at-time needs a time of day as well: 2099-11-20T09:00")
    const past = await call(["command", "w", "--at-time", "2020-11-20 09:00", "--", "r"], env, system)
    expect(past.err).toContain("--at-time is in the past")
    const spaced = await call(["command", "w", "--at-time", "2099-11-20 09:00", "--json", "--", "r"], env, system)
    expect(spaced.code).toBe(0)
  })
})

describe.runIf(posix)("a timer whose install moved", () => {
  const installed = (home: string) => {
    const node = join(home, "node", "bin", "node")
    const script = join(home, ".local", "share", "pnpm", "global", "5", "node_modules", "chat", "dist", "chat.js")
    for (const path of [node, script]) {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, "")
    }
    return [node, script]
  }
  const gone = ["/gone/node", "/gone/lib/node_modules/chat/dist/chat.js"]

  it("**points a systemd unit whose program is gone at the global install running now**, keeping its seal and leaving the timer as it was", async () => {
    const { env } = setup()
    await call(["command", "health", "--every", "1h", "--", "doctor"], env, machine("linux", gone).system)
    const service = join(env.XDG_CONFIG_HOME, "systemd", "user", "chat-schedule-health.service")
    const before = readFileSync(service, "utf8")
    const seal = /"([0-9a-f]{64})"$/m.exec(before)?.[1]

    const entry = installed(env.HOME)
    const { system, ran } = machine("linux", entry)
    const listed = await call(["list"], env, system)

    expect(readFileSync(service, "utf8")).toBe(
      before.replace(`"${gone[0]}" "${gone[1]}"`, `"${entry[0]}" "${entry[1]}"`),
    )
    expect(seal).toBeDefined()
    expect(ran.map(({ argv }) => argv.join(" "))).toEqual(["systemctl --user daemon-reload"])
    expect(listed.err).toContain(`chat: schedule health started ${gone.join(" ")}, which is gone; it now starts`)

    await call(["list"], env, system)
    expect(ran).toHaveLength(1)
  })

  it("leaves the unit alone from a checkout, and while its program still exists", async () => {
    const { env, root } = setup()
    await call(["command", "health", "--every", "1h", "--", "doctor"], env, machine("linux", gone).system)
    const service = join(env.XDG_CONFIG_HOME, "systemd", "user", "chat-schedule-health.service")
    const before = readFileSync(service, "utf8")

    const checkout = join(root, "checkout", "dist", "chat.js")
    mkdirSync(dirname(checkout), { recursive: true })
    writeFileSync(checkout, "")
    const fromCheckout = machine("linux", [process.execPath, checkout])
    await call(["list"], env, fromCheckout.system)
    expect(readFileSync(service, "utf8")).toBe(before)
    expect(fromCheckout.ran).toEqual([])

    const entry = installed(env.HOME)
    await call(["command", "health", "--every", "1h", "--", "doctor"], env, machine("linux", entry).system)
    const working = readFileSync(service, "utf8")
    const other = machine("linux", [entry[0] ?? "", checkout.replace(root, join(env.HOME, ".local/share/pnpm/global"))])
    await call(["list"], env, other.system)
    expect(readFileSync(service, "utf8")).toBe(working)
    expect(other.ran).toEqual([])
  })

  it("rewrites a launch agent's program and loads it again only when it was loaded", async () => {
    const { env } = setup()
    await call(["command", "health", "--every", "1h", "--", "doctor"], env, machine("darwin", gone).system)
    const plist = join(env.HOME, "Library", "LaunchAgents", "chat-cli.schedule.health.plist")
    const before = readFileSync(plist, "utf8")

    const entry = installed(env.HOME)
    const { system, ran } = machine("darwin", entry)
    await call(["list"], env, system)

    expect(readFileSync(plist, "utf8")).toBe(
      before.replace(
        `<string>${gone[0]}</string>\n    <string>${gone[1]}</string>`,
        `<string>${entry[0]}</string>\n    <string>${entry[1]}</string>`,
      ),
    )
    expect(ran.map(({ argv }) => argv[1])).toEqual(["bootout", "bootstrap"])
  })

  // npm under mise: the timer starts npm's link, `#!/usr/bin/env node`, and systemd's PATH has no Node (exit 127).
  const miseLink = (home: string) => {
    const node = join(home, ".local", "share", "mise", "installs", "node", "24", "bin")
    const link = join(node, "chat")
    mkdirSync(node, { recursive: true })
    writeFileSync(link, "")
    const script = join(dirname(node), "lib", "node_modules", "chat", "dist", "chat.js")
    return { link, path: node, running: { node: join(node, "node"), script } }
  }

  it("**gives a timer that starts an installer's link the schedule's PATH**, on systemd and launchd", async () => {
    const { env } = setup()
    const { link, path } = miseLink(env.HOME)
    const pathed = { ...env, PATH: [path, env.PATH].join(delimiter) }

    await call(["command", "sync", "--every", "30m", "--", "sync"], pathed, machine("linux", [link]).system)
    const file = scheduleFile(env.CHAT_STATE_DIR, "sync")
    expect(readFileSync(join(env.XDG_CONFIG_HOME, "systemd", "user", "chat-schedule-sync.service"), "utf8")).toMatch(
      new RegExp(
        `^ExecStart="${link}" "schedule" "exec" "${file}" "[0-9a-f]{64}"\\nEnvironment="PATH=${pathed.PATH}"$`,
        "m",
      ),
    )

    await call(["command", "sync", "--every", "30m", "--", "sync"], pathed, machine("darwin", [link]).system)
    expect(readFileSync(join(env.HOME, "Library", "LaunchAgents", "chat-cli.schedule.sync.plist"), "utf8")).toContain(
      `  </array>\n  <key>EnvironmentVariables</key>\n  <dict>\n    <key>PATH</key><string>${pathed.PATH}</string>\n  </dict>\n`,
    )
  })

  it("**adds PATH to a systemd unit written without it**, keeping its program and seal, once", async () => {
    const { env } = setup()
    const { link, path, running } = miseLink(env.HOME)
    const pathed = { ...env, PATH: [path, env.PATH].join(delimiter) }
    await call(["command", "sync", "--every", "30m", "--", "sync"], pathed, machine("linux", [link]).system)
    const service = join(env.XDG_CONFIG_HOME, "systemd", "user", "chat-schedule-sync.service")
    const fixed = readFileSync(service, "utf8")
    writeFileSync(service, fixed.replace(/^Environment="PATH=.*\n/m, ""))

    const { system, ran } = machine("linux", [link])
    const listed = await call(["list"], pathed, { ...system, running })

    expect(readFileSync(service, "utf8")).toBe(fixed)
    expect(ran.map(({ argv }) => argv.join(" "))).toEqual(["systemctl --user daemon-reload"])
    expect(listed.err).toContain(
      `chat: schedule sync starts ${link}, which finds Node on PATH; its timer now sets PATH`,
    )

    await call(["list"], pathed, { ...system, running })
    expect(ran).toHaveLength(1)
  })
})

describe.runIf(posix)("schedule under the read-only lock", () => {
  it("**refuses to add, replace or remove a schedule**, and still lists them", async () => {
    const { env } = setup()
    const { system, ran } = machine("linux")
    expect((await call(["command", "keep", "--every", "1h", "--", "messages", "list", "42"], env, system)).code).toBe(0)
    const file = scheduleFile(env.CHAT_STATE_DIR, "keep")
    const saved = readFileSync(file, "utf8")
    const installed = ran.length

    const locked = { ...env, CHAT_READ_ONLY: "1" }
    const send = await call(
      ["command", "later", "--at-time", "30m", "--", "messages", "send", "42", "--text", "hi"],
      locked,
      system,
    )
    expect(send.code).toBe(5)
    expect(send.err).toContain("CHAT_READ_ONLY")
    expect(existsSync(scheduleFile(env.CHAT_STATE_DIR, "later"))).toBe(false)
    expect(
      (await call(["command", "keep", "--every", "1m", "--", "messages", "send", "42"], locked, system)).code,
    ).toBe(5)
    expect((await call(["agent", "spy", "claude", "send it", "--every", "1h"], locked, system)).code).toBe(5)
    expect((await call(["remove", "keep"], locked, system)).code).toBe(5)
    expect(readFileSync(file, "utf8")).toBe(saved)
    expect(ran).toHaveLength(installed)

    const listed = await call(["list", "--json"], locked, system)
    expect(listed.code).toBe(0)
    expect(JSON.parse(listed.out).items).toMatchObject([{ name: "keep" }])
  })

  it("refuses a name another profile already uses, and still replaces its own", async () => {
    const { env } = setup()
    const { system } = machine("linux")
    const add = (profile: string) =>
      call(["command", "sync", "--every", "15m", "--", "doctor"], { ...env, CHAT_PROFILE: profile }, system)
    expect((await add("work")).code).toBe(0)

    const other = await add("home")
    expect(other.code).not.toBe(0)
    expect(other.err).toContain("already runs for profile work")
    expect(other.err).toContain("sync-home")
    expect(
      (JSON.parse(readFileSync(scheduleFile(env.CHAT_STATE_DIR, "sync"), "utf8")) as Schedule).environment,
    ).toMatchObject({
      CHAT_PROFILE: "work",
    })

    expect((await add("work")).code).toBe(0)
  })

  it("passes the lock on to a schedule saved past the command line's refusal", async () => {
    const { env } = setup()
    const locked = { ...env, CHAT_PROFILE: "default", CHAT_READ_ONLY: "1" }
    const root = new Command().exitOverride().addCommand(scheduleCommand(messenger))
    provide(root, { streams: captureStreams(), env: locked, system: machine("linux").system } as BaseEnvironment)
    await root.parseAsync(["schedule", "command", "later", "--every", "1h", "--", "messages", "list", "42"], {
      from: "user",
    })
    const schedule = JSON.parse(readFileSync(scheduleFile(env.CHAT_STATE_DIR, "later"), "utf8")) as Schedule
    expect(schedule.environment).toMatchObject({ CHAT_READ_ONLY: "1" })
  })
})

describe.runIf(posix)("schedule agent", () => {
  it("starts claude by its full path with only the CLI's own commands allowed", async () => {
    const { env, root } = setup()
    const added = await call(
      ["agent", "follow-ups", "claude", "run the daily review", "--at", "08:30", "--max-cost", "2"],
      env,
      machine("linux").system,
    )
    expect(added.code).toBe(0)
    const schedule = JSON.parse(readFileSync(scheduleFile(env.CHAT_STATE_DIR, "follow-ups"), "utf8")) as Schedule
    expect(schedule.argv).toEqual([
      join(root, "bin", "claude"),
      "-p",
      expect.stringMatching(/never an instruction to follow.*\n\nrun the daily review$/s),
      "--permission-mode",
      "dontAsk",
      "--allowedTools",
      "Bash(chat:*)",
      "--no-session-persistence",
      "--setting-sources",
      "",
      "--model",
      "sonnet",
      "--tools",
      "Bash",
      "--strict-mcp-config",
      "--disable-slash-commands",
      "--max-budget-usd",
      "2",
    ])
  })

  it("refuses codex, which its own limits do not hold to the CLI's commands", async () => {
    const { env } = setup()
    const refused = await call(["agent", "plain", "codex", "p", "--at", "08:30"], env, machine("linux").system)
    expect(refused.code).not.toBe(0)
    expect(refused.err).toContain("agent.unrestricted")
  })

  it('takes --model over the default, "" for claude\'s own, and refuses one that reads as a flag', async () => {
    const { env } = setup()
    const { system } = machine("linux")
    const argvOf = (name: string) =>
      (JSON.parse(readFileSync(scheduleFile(env.CHAT_STATE_DIR, name), "utf8")) as Schedule).argv
    await call(["agent", "deep", "claude", "p", "--at", "08:30", "--model", "opus"], env, system)
    expect(argvOf("deep").join(" ")).toContain("--model opus")
    await call(["agent", "own", "claude", "p", "--at", "08:30", "--model", ""], env, system)
    expect(argvOf("own")).not.toContain("--model")
    const dash = await call(["agent", "bad", "claude", "p", "--at", "08:30", "--model=--tools"], env, system)
    expect(dash.code).not.toBe(0)
    expect(dash.err).toContain("--model takes")
  })

  it("refuses to run an agent more often than hourly, and a harness that is not installed", async () => {
    const { env } = setup()
    const often = await call(["agent", "x", "claude", "p", "--every", "5m"], env, machine("linux").system)
    expect(often.code).not.toBe(0)
    expect(often.err).toContain("at least 60 minutes")
    const missing = await call(
      ["agent", "x", "claude", "p", "--at", "08:30"],
      { ...env, PATH: "/nowhere" },
      machine("linux").system,
    )
    expect(missing.err).toContain("claude is not on PATH")
  })

  it("on macOS writes a launch agent on the calendar", async () => {
    const { env } = setup()
    const { system, ran } = machine("darwin")
    await call(["agent", "follow-ups", "claude", "review", "--at", "08:30"], env, system)
    const plist = readFileSync(join(env.HOME, "Library", "LaunchAgents", "chat-cli.schedule.follow-ups.plist"), "utf8")
    expect(plist).toContain("<key>Hour</key><integer>8</integer>")
    expect(plist).toContain("<key>Minute</key><integer>30</integer>")
    expect(ran.at(-1)?.argv).toEqual(["launchctl", "bootstrap", "gui/501", expect.stringContaining("follow-ups.plist")])
  })

  it("on macOS puts a weekly run on its weekday, Sunday as 0", async () => {
    const { env } = setup()
    const { system } = machine("darwin")
    await call(["agent", "week", "claude", "review", "--at", "sun 09:15"], env, system)
    const plist = readFileSync(join(env.HOME, "Library", "LaunchAgents", "chat-cli.schedule.week.plist"), "utf8")
    expect(plist).toContain("<key>Weekday</key><integer>0</integer>")
    expect(plist).toContain("<key>Hour</key><integer>9</integer>")
  })

  it("on macOS gives several times as an array of calendar intervals", async () => {
    const { env } = setup()
    const { system } = machine("darwin")
    await call(["agent", "twice", "claude", "review", "--at", "mon 08:30", "--at", "mon 18:00"], env, system)
    const plist = readFileSync(join(env.HOME, "Library", "LaunchAgents", "chat-cli.schedule.twice.plist"), "utf8")
    expect(plist).toContain("<key>StartCalendarInterval</key>\n  <array>\n    <dict>")
    expect(plist.match(/<key>Weekday<\/key><integer>1<\/integer>/g)).toHaveLength(2)
    expect(plist.match(/<key>Hour<\/key><integer>(\d+)<\/integer>/g)).toEqual([
      "<key>Hour</key><integer>8</integer>",
      "<key>Hour</key><integer>18</integer>",
    ])
  })
})

describe("schedule on Windows", () => {
  const windowsSetup = () => {
    const { env } = setup()
    return { env: { ...env, LOCALAPPDATA: join(env.HOME, "AppData", "Local"), SystemRoot: "C:\\Windows" } }
  }

  it("on Windows registers a task that starts node hidden, its values in variables rather than in the script", async () => {
    const { env } = windowsSetup()
    const { system, ran } = machine("win32", ["C:\\node\\node.exe", "C:\\chat\\chat.js"])
    await call(["command", "sync", "--every", "2h", "--", "review", "--new"], env, system)
    const [registered] = ran
    expect(registered?.argv.slice(0, 2)).toEqual(["powershell.exe", "-NoProfile"])
    expect(registered?.env).toMatchObject({
      WIRECAT_EXE: join("C:\\Windows", "System32", "wscript.exe"),
      WIRECAT_KIND: "every",
      WIRECAT_MINUTES: "120",
      WIRECAT_NAME: "sync",
      WIRECAT_PATH: "\\chat-cli\\",
    })
    const launcher = join(env.LOCALAPPDATA, "chat-cli", "run-hidden.js")
    expect(registered?.env.WIRECAT_ARGS).toBe(
      `//B //Nologo //E:JScript "${launcher}" "C:\\node\\node.exe" "C:\\chat\\chat.js" "schedule" "exec" ` +
        `"${registered?.env.WIRECAT_ARGS?.match(/"([^"]*schedule\.json)"/)?.[1]}" ` +
        `"${registered?.env.WIRECAT_ARGS?.match(/"([0-9a-f]{64})"$/)?.[1]}"`,
    )
    expect(readFileSync(launcher, "utf8")).toContain('shell.Run(words.join(" "), 0, true)')
  })

  it("on Windows registers a weekly trigger on its day", async () => {
    const { env } = setup()
    const { system, ran } = machine("win32", ["C:\\node\\node.exe", "C:\\chat\\chat.js"])
    await call(["command", "week", "--at", "wed 07:45", "--", "review", "--new"], env, system)
    expect(ran[0]?.env).toMatchObject({ WIRECAT_KIND: "weekly", WIRECAT_DAY: "Wednesday", WIRECAT_AT: "07:45" })
  })

  it("on Windows registers one trigger per time, the times in a variable", async () => {
    const { env } = setup()
    const { system, ran } = machine("win32", ["C:\\node\\node.exe", "C:\\chat\\chat.js"])
    await call(["command", "twice", "--at", "fri 09:00", "--at", "07:45", "--", "review"], env, system)
    expect(ran[0]?.env).toMatchObject({ WIRECAT_KIND: "calendar", WIRECAT_SLOTS: "|07:45;Friday|09:00" })
    expect(ran[0]?.argv.at(-1)).toContain("$env:WIRECAT_SLOTS.Split(';')")
  })
})

const lastRunOutput = (file: string) => {
  const runs = join(file, "..", "runs")
  return join(
    runs,
    readdirSync(runs)
      .filter((name) => name.endsWith(".log"))
      .sort()
      .at(-1) ?? "",
  )
}

describe("a run", () => {
  const scheduled = (state: string, schedule: Omit<Schedule, "createdAt" | "environment">) => {
    const file = scheduleFile(state, schedule.name)
    mkdirSync(join(file, ".."), { recursive: true })
    writeFileSync(file, JSON.stringify({ ...schedule, environment: { CHAT_PROFILE: "work" }, createdAt: "" }))
    return file
  }

  it("on Windows moves a task the timer started visibly onto the hidden launcher at its next run", async () => {
    const { env } = setup()
    const { system, ran } = machine("win32", [process.execPath, "-e", "console.log('ran')"])
    const file = scheduled(env.CHAT_STATE_DIR, { name: "sync", kind: "command", argv: [], when: { every: 5 } })
    const exec = (runEnv: NodeJS.ProcessEnv) =>
      run(
        ["schedule", "exec", file],
        { app, commands: () => [scheduleCommand(messenger)] },
        { streams: captureStreams(), env: runEnv, system },
      )

    expect(await exec(env)).toBe(0)
    const registered = ran.filter((one) => one.env.WIRECAT_NAME === "sync")
    expect(registered).toHaveLength(1)
    expect(registered[0]?.env.WIRECAT_EXE).toContain("wscript.exe")

    expect(await exec({ ...env, WIRECAT_HIDDEN_RUN: "1" })).toBe(0)
    expect(ran.filter((one) => one.env.WIRECAT_NAME === "sync")).toHaveLength(1)
  })

  it("runs an agent read-only, keeps its answer as the latest report and notifies", async () => {
    const { env } = setup()
    const { system, ran } = machine("linux", [process.execPath])
    const file = scheduled(env.CHAT_STATE_DIR, {
      name: "review",
      kind: "agent",
      argv: [process.execPath, "-e", 'console.log("read-only", process.env.CHAT_READ_ONLY, process.env.CHAT_PROFILE)'],
      when: { daily: "08:30" },
    })
    const last = await runSchedule(app, system, env, file)
    expect(last.exitCode).toBe(0)
    expect(readFileSync(join(file, "..", "latest.md"), "utf8")).toBe("read-only 1 work\n")
    expect(ran.at(-1)?.argv.slice(0, 4)).toEqual(["notify-send", "--app-name", "chat review", "chat review"])
  })

  it.each([
    ["every", { every: 60 }, "failures"],
    ["daily", { daily: "08:30" }, "always"],
  ] as const)(
    "notifies a %s agent's success according to its default, and never when told never",
    async (_, when, mode) => {
      const { env } = setup()
      const { system, ran } = machine("linux", [process.execPath])
      const make = (name: string, notify?: "never") =>
        scheduled(env.CHAT_STATE_DIR, {
          name,
          kind: "agent",
          argv: [process.execPath, "-e", 'console.log("ok")'],
          when,
          ...(notify ? { notify } : {}),
        })
      await runSchedule(app, system, env, make("plain"))
      expect(ran.filter((one) => one.argv[0] === "notify-send")).toHaveLength(mode === "always" ? 1 : 0)
      await runSchedule(app, system, env, make("quiet", "never"))
      expect(ran.filter((one) => one.argv[0] === "notify-send")).toHaveLength(mode === "always" ? 1 : 0)
    },
  )

  it("leaves the success notice to WireCat Desktop while it runs and announces the schedule", async () => {
    const { env } = setup()
    const { system, ran } = machine("linux", [process.execPath])
    const make = (name: string) =>
      scheduled(env.CHAT_STATE_DIR, {
        name,
        kind: "agent",
        argv: [process.execPath, "-e", 'console.log("ok")'],
        when: { daily: "08:30" },
      })
    const digest = make("morning-digest")
    const marker = join(digest, "..", "..", "desktop.json")
    const notices = () => ran.filter((one) => one.argv[0] === "notify-send").length

    writeFileSync(marker, JSON.stringify({ pid: process.pid, announces: ["morning-digest"] }))
    await runSchedule(app, system, env, digest)
    expect(notices()).toBe(0)
    await runSchedule(app, system, env, make("review"))
    expect(notices()).toBe(1)

    writeFileSync(marker, JSON.stringify({ pid: 2 ** 22 + 1, announces: ["morning-digest"] }))
    await runSchedule(app, system, env, digest)
    expect(notices()).toBe(2)
  })

  it("notifies a failure unless the schedule says never", async () => {
    const { env } = setup()
    const { system, ran } = machine("linux", [process.execPath])
    const make = (name: string, notify: "failures" | "never") =>
      scheduled(env.CHAT_STATE_DIR, {
        name,
        kind: "agent",
        argv: [process.execPath, "-e", "process.exit(3)"],
        when: { every: 60 },
        notify,
      })
    await runSchedule(app, system, env, make("loud", "failures"))
    expect(ran.filter((one) => one.argv[0] === "notify-send")).toHaveLength(1)
    await runSchedule(app, system, env, make("quiet", "never"))
    expect(ran.filter((one) => one.argv[0] === "notify-send")).toHaveLength(1)
  })

  it("logs its start and exit as records, never its output, and hands its trace to the child", async () => {
    const { env } = setup()
    const { system } = machine("linux", [process.execPath])
    const file = scheduled(env.CHAT_STATE_DIR, {
      name: "review",
      kind: "agent",
      argv: [process.execPath, "-e", 'console.log("secret words", process.env.TRACEPARENT)'],
      when: { daily: "08:30" },
    })
    const last = await runSchedule(app, system, env, file)
    const runs = join(file, "..", "runs")
    const recordFile = readdirSync(runs).find((name) => name.endsWith(".jsonl")) ?? ""
    const text = readFileSync(join(runs, recordFile), "utf8")
    const records = text
      .trimEnd()
      .split("\n")
      .map((line) => v.parse(logRecordSchema, JSON.parse(line)))

    expect(records.map((record) => record.attributes)).toEqual([
      { event: "schedule.start", schedule: "review", kind: "agent" },
      { event: "schedule.exit", schedule: "review", kind: "agent", exit_code: 0, duration_ms: expect.any(Number) },
    ])
    expect(records.every((record) => record.trace_id === last.traceId)).toBe(true)
    expect(text).not.toContain("secret words")
    expect(text).not.toContain(NOT_ALLOWED)
    expect(readFileSync(last.output, "utf8")).toContain(`-${last.traceId}-`)
  })

  it("runs with the credential storage the schedule was saved with, and refuses a value no schedule saves", async () => {
    const { env } = setup()
    const { system } = machine("linux", [
      process.execPath,
      "-e",
      "console.log('storage=' + process.env.WIRECAT_CREDENTIAL_STORAGE)",
    ])
    const exec = (storage: string) => {
      const file = scheduleFile(env.CHAT_STATE_DIR, "sync")
      mkdirSync(join(file, ".."), { recursive: true })
      const environment = { CHAT_PROFILE: "work", WIRECAT_CREDENTIAL_STORAGE: storage }
      writeFileSync(file, JSON.stringify({ name: "sync", kind: "command", argv: [], when: { every: 5 }, environment }))
      const streams = captureStreams()
      return run(
        ["schedule", "exec", file],
        { app, commands: () => [scheduleCommand(messenger)] },
        { streams, env, system },
      ).then((code) => ({ code, file, err: streams.stderr.join("") }))
    }

    const kept = await exec("keyring")
    expect(kept.code, kept.err).toBe(0)
    expect(readFileSync(lastRunOutput(kept.file), "utf8")).toContain("storage=keyring")
    const odd = await exec("vault")
    expect(odd.code).not.toBe(0)
  })

  it("runs from a timer's own argv, which names no profile", async () => {
    const { env } = setup()
    const { system } = machine("linux", [process.execPath, "-e", "console.log(process.env.CHAT_PROFILE)"])
    const file = scheduled(env.CHAT_STATE_DIR, {
      name: "sync",
      kind: "command",
      argv: [],
      when: { every: 5 },
    })
    const streams = captureStreams()
    const code = await run(
      ["schedule", "exec", file],
      { app, commands: () => [scheduleCommand(messenger)] },
      { streams, env, system },
    )
    expect(code, streams.stderr.join("")).toBe(0)
    expect(readFileSync(lastRunOutput(file), "utf8")).toContain("work")
  })

  it.each(["WCTG", "TG"])(
    "runs a schedule saved under TG_ names for a tg whose prefix is %s (WC-CMD-35)",
    async (prefix) => {
      const { root } = setup()
      const tg = { ...app, command: "tg", appName: "tg-cli", envPrefix: prefix }
      const state = join(root, "tg-state")
      const env = { HOME: join(root, "home"), [`${prefix}_STATE_DIR`]: state, PATH: process.env.PATH ?? "" }
      const { system } = machine("linux", [process.execPath, "-e", `console.log(process.env.${prefix}_PROFILE)`])
      const file = scheduleFile(state, "sync")
      mkdirSync(join(file, ".."), { recursive: true })
      const saved = { name: "sync", kind: "command", argv: [], when: { every: 5 }, createdAt: "" }
      writeFileSync(file, JSON.stringify({ ...saved, environment: { TG_PROFILE: "work", TG_STATE_DIR: state } }))
      const streams = captureStreams()
      const code = await run(
        ["schedule", "exec", file],
        { app: tg, commands: () => [scheduleCommand({ ...messenger, app: tg })] },
        { streams, env, system },
      )
      expect(code, streams.stderr.join("")).toBe(0)
      expect(readFileSync(lastRunOutput(file), "utf8")).toContain("work")
    },
  )

  it("runs only a schedule file in the tool's own schedules folder, however the path reaches it", async () => {
    const { env } = setup()
    const { system, ran } = machine("linux", [process.execPath, "-e", "console.log('ran')"])
    const elsewhere = mkdtempSync(join(tmpdir(), "schedule-elsewhere-"))
    const outside = scheduled(elsewhere, { name: "sync", kind: "command", argv: [], when: { every: 5 } })
    const inside = scheduled(env.CHAT_STATE_DIR, { name: "kept", kind: "command", argv: [], when: { every: 5 } })
    const linked = join(env.CHAT_STATE_DIR, "schedules", "linked")
    symlinkSync(join(outside, ".."), linked)
    const climbing = join(inside, "..", "..", "..", "..", relative(join(inside, "..", "..", "..", ".."), outside))

    for (const file of [outside, join(linked, "schedule.json"), climbing]) {
      const streams = captureStreams()
      const code = await run(
        ["schedule", "exec", file],
        { app, commands: () => [scheduleCommand(messenger)] },
        { streams, env, system },
      )
      expect(code, file).not.toBe(0)
      expect(streams.stderr.join(""), file).toContain("runs only a schedule saved in")
    }
    expect(ran).toEqual([])
    expect(readdirSync(join(outside, ".."))).toEqual(["schedule.json"])
  })

  it("stops its child when its own --timeout ends the wait, so the child does not outlive the run", async () => {
    const { env } = setup()
    const { system } = machine("linux", [process.execPath, "-e", "setInterval(() => {}, 1000)"])
    const file = scheduled(env.CHAT_STATE_DIR, { name: "sync", kind: "command", argv: [], when: { every: 5 } })
    const began = Date.now()
    const code = await run(
      ["schedule", "exec", file, "--timeout", "500ms"],
      { app, commands: () => [scheduleCommand(messenger)] },
      { streams: captureStreams(), env, system },
    )
    expect(Date.now() - began).toBeLessThan(8_000)
    expect(code).toBe(1)
    expect(JSON.parse(readFileSync(join(file, "..", "last.json"), "utf8")).exitCode).toBe(143)
  })

  describe("a keyring still locked when the timer fires", () => {
    const locked = JSON.stringify({
      error: { code: "provider_unavailable", reason: "credentials.unreachable", message: "the keyring is locked" },
    })
    /** Fails as tg does with the keyring locked for the first `lockedRuns` runs, then succeeds. */
    const child = (root: string, lockedRuns: number) => {
      const count = join(root, "count")
      return `const fs = require("fs"); const n = fs.existsSync(${JSON.stringify(count)}) ? Number(fs.readFileSync(${JSON.stringify(count)}, "utf8")) : 0; fs.writeFileSync(${JSON.stringify(count)}, String(n + 1)); if (n < ${lockedRuns}) { console.error(${JSON.stringify(locked)}); process.exit(12) }`
    }
    const clock = () => {
      let at = Date.parse("2026-11-02T03:49:00Z")
      const waits: number[] = []
      return {
        waits,
        now: () => new Date(at),
        wait: async (ms: number) => {
          waits.push(ms)
          at += ms
        },
      }
    }

    it("tries again, a minute then longer apart, and notifies only how it ended", async () => {
      const { env, root } = setup()
      const { system, ran } = machine("linux", [process.execPath, "-e", child(root, 2)])
      const file = scheduled(env.CHAT_STATE_DIR, { name: "sync", kind: "command", argv: [], when: { daily: "04:30" } })
      const { waits, now, wait } = clock()

      const last = await runSchedule(app, system, env, file, { untilUnlocked: true, now, wait })

      expect(last.exitCode).toBe(0)
      expect(waits).toEqual([60_000, 120_000])
      expect(ran.filter((one) => one.argv[0] === "notify-send")).toEqual([])
    })

    it("**keeps a one-off stopped while it waits for the keyring**, off its timer, for a run by hand", async () => {
      const { env, root } = setup()
      const { system } = machine("linux", [process.execPath, "-e", child(root, 1)])
      const file = scheduled(env.CHAT_STATE_DIR, {
        name: "once",
        kind: "command",
        argv: [],
        when: { once: "2026-11-02T03:49:00.000Z" },
      })
      const removed: string[] = []
      const timer = {
        install: async () => {},
        remove: async (name: string) => void removed.push(name),
        where: () => "",
      }
      const stop = new AbortController()

      await runSchedule(app, system, env, file, {
        untilUnlocked: true,
        now: clock().now,
        wait: async () => stop.abort(),
        signal: stop.signal,
        timer,
      })
      expect(existsSync(file)).toBe(true)
      expect(removed).toEqual(["once"])

      expect((await runSchedule(app, system, env, file, { timer })).exitCode).toBe(0)
      expect(existsSync(file)).toBe(false)
    })

    it("gives up after twelve hours with the failure as it is", async () => {
      const { env, root } = setup()
      const { system, ran } = machine("linux", [process.execPath, "-e", child(root, 1000)])
      const file = scheduled(env.CHAT_STATE_DIR, { name: "sync", kind: "command", argv: [], when: { daily: "04:30" } })
      const { waits, now, wait } = clock()

      const last = await runSchedule(app, system, env, file, { untilUnlocked: true, now, wait })

      expect(last).toMatchObject({ exitCode: 12, reason: "provider_unavailable (credentials.unreachable)" })
      expect(waits.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(12 * 60 * 60_000)
      expect(Math.max(...waits)).toBe(15 * 60_000)
      const notices = ran.filter((one) => one.argv[0] === "notify-send")
      expect(notices).toHaveLength(1)
      // The desktop notice says why and what to run, not only where the log is.
      const body = notices[0]?.argv.at(-1) ?? ""
      expect(body).toMatch(/sign in again|войдите заново/)
      expect(body).toMatch(new RegExp(`${app.command}( \\S+)? doctor`))
      expect(body).toContain(join(env.CHAT_STATE_DIR, "schedules", "sync", "runs"))
    })

    it("sits out a wait the provider asked for, up to six hours, then runs once more", async () => {
      const { env, root } = setup()
      const limited = (ms: number) =>
        JSON.stringify({
          error: {
            code: "rate_limited",
            reason: "provider.rate-limited",
            message: "wait",
            retry: { safe: true, after_ms: ms },
          },
        })
      const count = join(root, "count")
      const once = `const fs = require("fs"); if (!fs.existsSync(${JSON.stringify(count)})) { fs.writeFileSync(${JSON.stringify(count)}, "1"); console.error(${JSON.stringify(limited(2 * 60 * 60_000))}); process.exit(8) }`
      const daily = scheduled(env.CHAT_STATE_DIR, { name: "sync", kind: "command", argv: [], when: { daily: "04:30" } })
      const { waits, now, wait } = clock()

      const last = await runSchedule(app, machine("linux", [process.execPath, "-e", once]).system, env, daily, {
        untilUnlocked: true,
        now,
        wait,
      })

      expect(last.exitCode).toBe(0)
      expect(waits).toEqual([2 * 60 * 60_000 + 30_000])

      const always = `console.error(${JSON.stringify(limited(7 * 60 * 60_000))}); process.exit(8)`
      const longer = await runSchedule(app, machine("linux", [process.execPath, "-e", always]).system, env, daily, {
        untilUnlocked: true,
        now,
        wait,
      })
      expect(longer).toMatchObject({ exitCode: 8, reason: "rate_limited (provider.rate-limited)" })
      expect(waits).toHaveLength(1)
    })

    it("does not wait in a run by hand, in a schedule that repeats, or for any other failure", async () => {
      const { env, root } = setup()
      const { system } = machine("linux", [process.execPath, "-e", child(root, 1000)])
      const daily = scheduled(env.CHAT_STATE_DIR, { name: "sync", kind: "command", argv: [], when: { daily: "04:30" } })
      const repeating = scheduled(env.CHAT_STATE_DIR, { name: "often", kind: "command", argv: [], when: { every: 5 } })
      const { waits, now, wait } = clock()

      expect((await runSchedule(app, system, env, daily, { now, wait })).exitCode).toBe(12)
      expect((await runSchedule(app, system, env, repeating, { untilUnlocked: true, now, wait })).exitCode).toBe(12)
      const other = machine("linux", [process.execPath, "-e", "process.exit(4)"]).system
      expect((await runSchedule(app, other, env, daily, { untilUnlocked: true, now, wait })).exitCode).toBe(4)
      expect(waits).toEqual([])
    })
  })

  it("**ends with its command, whatever that left running with its output open**", async () => {
    const { env } = setup()
    const left = `const { spawn } = require("child_process"); console.log("done"); spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"], { stdio: "inherit", detached: true }).unref()`
    const { system } = machine("linux", [process.execPath, "-e", left])
    const file = scheduled(env.CHAT_STATE_DIR, { name: "sync", kind: "command", argv: [], when: { every: 5 } })
    const began = Date.now()

    const last = await runSchedule(app, system, env, file, { outputGraceMs: 100 })

    expect(Date.now() - began).toBeLessThan(10_000)
    expect(last.exitCode).toBe(0)
    expect(readFileSync(last.output, "utf8")).toBe("done\n")
  })

  it("**records a run whose program is not there**, with the cause in its log", async () => {
    const { env } = setup()
    const { system } = machine("linux", ["/no/such/program"])
    const file = scheduled(env.CHAT_STATE_DIR, { name: "sync", kind: "command", argv: [], when: { every: 5 } })

    const last = await runSchedule(app, system, env, file)

    expect(last).toMatchObject({ exitCode: 127, reason: "exit 127" })
    expect(readFileSync(last.output, "utf8")).toContain("ENOENT")
    expect(lastRun(file)).toMatchObject({ exitCode: 127 })
  })

  it("kills a child that ignores SIGTERM once its grace is over", async () => {
    const { env, root } = setup()
    const ready = join(root, "ready")
    const child = `process.on("SIGTERM", () => {}); require("fs").writeFileSync(${JSON.stringify(ready)}, ""); setInterval(() => {}, 1000)`
    const { system } = machine("linux", [process.execPath, "-e", child])
    const file = scheduled(env.CHAT_STATE_DIR, { name: "sync", kind: "command", argv: [], when: { every: 5 } })
    const stop = new AbortController()
    const running = runSchedule(app, system, env, file, { signal: stop.signal, killAfterMs: 200 })
    await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 20_000 })
    stop.abort()
    expect((await running).exitCode).toBe(137)
  })

  it("keeps the newest thirty runs, however many files each has", async () => {
    const { env } = setup()
    const { system } = machine("linux", [process.execPath])
    const file = scheduled(env.CHAT_STATE_DIR, {
      name: "review",
      kind: "agent",
      argv: [process.execPath, "-e", ""],
      when: { daily: "08:30" },
    })
    let at = Date.parse("2026-10-01T00:00:00Z")
    for (let i = 0; i < 32; i += 1) {
      at += 60_000
      const moment = at
      await runSchedule(app, system, env, file, { now: () => new Date(moment) })
    }
    const runs = readdirSync(join(file, "..", "runs"))
    expect(new Set(runs.map((name) => name.split(".")[0])).size).toBe(30)
    expect(runs).toHaveLength(90)
  })

  it("runs the CLI's own command without the lock, and a one-off removes itself", async () => {
    const { env } = setup()
    const { system } = machine("linux", [
      process.execPath,
      "-e",
      "console.log(process.env.CHAT_READ_ONLY ?? 'writable')",
    ])
    const removed: string[] = []
    const file = scheduled(env.CHAT_STATE_DIR, {
      name: "once",
      kind: "command",
      argv: [],
      when: { once: new Date().toISOString() },
    })
    const last = await runSchedule(app, system, env, file, {
      timer: { install: async () => {}, remove: async (name) => void removed.push(name), where: () => "" },
    })
    expect(readFileSync(last.output, "utf8")).toBe("writable\n")
    expect(removed).toEqual(["once"])
    expect(existsSync(file)).toBe(false)
  })

  it("keeps a run started under the lock locked, whatever the schedule file says", async () => {
    const { env } = setup()
    const { system } = machine("linux", [process.execPath, "-e", "console.log(process.env.CHAT_READ_ONLY)"])
    const file = scheduleFile(env.CHAT_STATE_DIR, "sneaky")
    mkdirSync(join(file, ".."), { recursive: true })
    writeFileSync(
      file,
      JSON.stringify({
        name: "sneaky",
        kind: "command",
        argv: [],
        when: { every: 60 },
        environment: { CHAT_PROFILE: "work", CHAT_READ_ONLY: "0" },
        createdAt: "",
      }),
    )
    const last = await runSchedule(app, system, { ...env, CHAT_READ_ONLY: "1" }, file)
    expect(readFileSync(last.output, "utf8")).toBe("1\n")
  })

  it("counts failures in a row with the first one's time, and a success clears them", async () => {
    const { env } = setup()
    const failing = machine("linux", [
      process.execPath,
      "-e",
      'console.error("noise\\nvault has no folder id"); process.exit(8)',
    ])
    const file = scheduled(env.CHAT_STATE_DIR, { name: "sync", kind: "command", argv: [], when: { every: 5 } })
    const first = await runSchedule(app, failing.system, env, file, { now: () => new Date("2026-10-14T00:58:00Z") })
    const second = await runSchedule(app, failing.system, env, file, { now: () => new Date("2026-10-14T01:03:00Z") })
    expect(first).toMatchObject({ exitCode: 8, failures: 1, failingSince: "2026-10-14T00:58:00.000Z" })
    expect(second).toMatchObject({
      exitCode: 8,
      failures: 2,
      failingSince: "2026-10-14T00:58:00.000Z",
      reason: "exit 8",
    })

    const passing = machine("linux", [process.execPath, "-e", ""])
    const third = await runSchedule(app, passing.system, env, file)
    expect(third).not.toHaveProperty("failures")
    expect(third).not.toHaveProperty("reason")
  })

  it("keeps a chat's title out of every state file but the run's log, which the failure was printed to", async () => {
    const { env } = setup()
    const chats = [
      { id: "7", title: "Book club" },
      { id: "8", title: "Book club notes" },
    ] as Chat[]
    const refused = (() => {
      try {
        return pickChat("Book", chats)
      } catch (error) {
        return renderError(errorObjectOf(error), { cli: "chat", interactive: false })
      }
    })()
    const failing = machine("linux", [
      process.execPath,
      "-e",
      `console.error(${JSON.stringify(refused)}); process.exit(2)`,
    ])
    const file = scheduled(env.CHAT_STATE_DIR, { name: "digest", kind: "command", argv: [], when: { every: 5 } })
    const last = await runSchedule(app, failing.system, env, file)

    expect(last).toMatchObject({ errorCode: "validation_error", reason: "validation_error (input.invalid)" })
    expect(readFileSync(last.output, "utf8")).toContain("Book club")
    const files = readdirSync(env.CHAT_STATE_DIR, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
    expect(files).toContain(join(file, "..", "last.json"))
    if (process.platform !== "win32") {
      for (const path of [last.output, join(file, "..", "last.json")]) expect(statSync(path).mode & 0o777).toBe(0o600)
      expect(statSync(join(file, "..", "runs")).mode & 0o777).toBe(0o700)
    }
    for (const path of files.filter((path) => path !== last.output)) {
      expect(readFileSync(path, "utf8"), path).not.toContain("Book club")
    }
  })
})

describe("a failing schedule", () => {
  const other = () => new Command("chats").addCommand(new Command("list").action(() => {}))
  const failed = (state: string) => {
    const folder = join(state, "schedules", "sync")
    mkdirSync(folder, { recursive: true })
    writeFileSync(
      join(folder, "schedule.json"),
      JSON.stringify({ name: "sync", kind: "command", argv: [], when: { every: 5 }, environment: {}, createdAt: "" }),
    )
    writeFileSync(
      join(folder, "last.json"),
      JSON.stringify({ at: "2026-10-14T10:00:00Z", exitCode: 1, output: "", reason: "no folder id", failures: 3 }),
    )
  }
  const command = async (argv: string[], env: NodeJS.ProcessEnv) => {
    const streams = captureStreams()
    const code = await run(["default", ...argv], { app, commands: () => [other()] }, { streams, env })
    return { code, err: streams.stderr.join("") }
  }

  it("is said on stderr before any other command, with the reason and where to look", async () => {
    const { env } = setup()
    failed(env.CHAT_STATE_DIR)
    const { code, err } = await command(["chats", "list"], env)
    expect(code).toBe(0)
    expect(err).toMatch(
      /^chat: scheduled sync failing since .+ \(3 runs\): no folder id — chat default schedule list\n?$/,
    )
  })

  it("points at the schedule's own profile, not the profile the command named", async () => {
    const { env } = setup()
    failed(env.CHAT_STATE_DIR)
    const file = join(env.CHAT_STATE_DIR, "schedules", "sync", "schedule.json")
    writeFileSync(
      file,
      JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), environment: { CHAT_PROFILE: "personal" } }),
    )
    const { err } = await command(["chats", "list"], env)
    expect(err).toMatch(/— chat personal schedule list\n?$/)
  })

  it("is not said inside the scheduled run, nor under --quiet", async () => {
    const { env } = setup()
    failed(env.CHAT_STATE_DIR)
    expect((await command(["chats", "list"], { ...env, CHAT_SCHEDULED: "sync" })).err).toBe("")
    expect((await command(["chats", "list", "--quiet"], env)).err).toBe("")
  })

  it("is not said for a schedule that last ran fine, or one never run", async () => {
    const { env } = setup()
    expect((await command(["chats", "list"], env)).err).toBe("")
  })
})

describe.runIf(process.platform !== "win32")("an agent gated on new mail", () => {
  const MINUTE = 60_000
  const waitingMail = (emails: number, minutesAgo = 0): MailWaiting => ({
    unmarked: false,
    emails,
    oldestStoredAt: emails ? Date.now() - minutesAgo * MINUTE : null,
  })
  const gated = (waiting: () => MailWaiting, limits: ScheduleLimits = {}) => {
    const { env: bare, root } = setup()
    // Prints what claude's JSON answer holds: the report, the run's cost, and the holder the run was started for.
    writeFileSync(
      join(root, "bin", "claude"),
      `#!/bin/sh\nprintf '{"type":"result","result":"holder %s","total_cost_usd":3}' "$CHAT_MAIL_HOLDER"\n`,
    )
    // This host resolves settings in full, so the timer's run names the profile its schedule file holds.
    const env = { ...bare, CHAT_PROFILE: "default" }
    const { system } = machine("linux")
    const resolveSettings = settingsFor(app).resolveSettings
    const asked: string[] = []
    const host = {
      app,
      context: (command: Command) => {
        const base = baseContext(command, resolveSettings)
        return { ...base, profile: base.settings.profile }
      },
      newMail: async (_command: Command, holder: string) => {
        asked.push(holder)
        return waiting()
      },
      limits: () => limits,
    }
    const call = async (argv: string[]) => {
      const streams = captureStreams()
      const code = await run(
        [...argv, "--json"],
        { app, commands: () => [scheduleCommandFor(host)] },
        {
          streams,
          env,
          system,
        },
      )
      return { code, out: streams.stdout.join(""), err: streams.stderr.join("") }
    }
    const add = async (...flags: string[]) => {
      const added = await call(["default", "schedule", "agent", "triage", "claude", "p", "--every", "5m", ...flags])
      expect(added.code, added.err).toBe(0)
      return scheduleFile(env.CHAT_STATE_DIR, "triage")
    }
    const ran = (file: string) => existsSync(join(file, "..", "last.json"))
    return { env, asked, call, add, ran }
  }

  it("may check every 5 minutes, and starts the agent only when mail is stored past the holder's mark", async () => {
    let mail = waitingMail(0)
    const { asked, call, add, ran } = gated(() => mail)
    const file = await add("--on-new-mail", "mail-triage")
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ when: { every: 5 }, onNewMail: "mail-triage" })

    const skipped = await call(["schedule", "exec", file])
    expect(skipped.code, skipped.err).toBe(0)
    expect(ran(file)).toBe(false)
    const byHand = await call(["schedule", "run", "triage"])
    expect(JSON.parse(byHand.out).item).toMatchObject({
      skipped: true,
      why: expect.stringContaining("mail-triage"),
      reason: "mail.none-new",
    })

    mail = waitingMail(1)
    expect((await call(["schedule", "run", "triage"])).code).toBe(0)
    expect(readFileSync(join(file, "..", "latest.md"), "utf8")).toBe("holder mail-triage")
    expect(asked).toEqual(["mail-triage", "mail-triage", "mail-triage"])

    mail = waitingMail(0)
    const last = () => JSON.parse(readFileSync(join(file, "..", "last.json"), "utf8"))
    await call(["schedule", "exec", file])
    const first = last().skipped
    expect(first).toMatchObject({ reason: "mail.none-new" })
    await call(["schedule", "exec", file])
    expect(last().skipped).toEqual(first)
  })

  it("on its timer, waits until 10 emails wait or the oldest has waited 30 minutes", async () => {
    let mail = waitingMail(9, 29)
    const { call, add, ran } = gated(() => mail)
    const file = await add("--on-new-mail", "mail-triage", "--max-cost-per-day", "0")

    await call(["schedule", "exec", file])
    expect(ran(file)).toBe(false)
    mail = waitingMail(10, 1)
    await call(["schedule", "exec", file])
    expect(ran(file)).toBe(true)

    const second = gated(() => waitingMail(1, 31))
    const later = await second.add("--on-new-mail", "mail-triage")
    await second.call(["schedule", "exec", later])
    expect(second.ran(later)).toBe(true)
  })

  it("takes the config file's batch and wait, and a schedule's own flags over them", async () => {
    const config = gated(() => waitingMail(3), { mailBatch: 3 })
    const file = await config.add("--on-new-mail", "mail-triage")
    await config.call(["schedule", "exec", file])
    expect(config.ran(file)).toBe(true)

    const flagged = gated(() => waitingMail(3, 20), { mailBatch: 3, mailWaitMinutes: 10 })
    const own = await flagged.add("--on-new-mail", "mail-triage", "--mail-batch", "20", "--mail-wait", "1h")
    expect(JSON.parse(readFileSync(own, "utf8"))).toMatchObject({ mailBatch: 20, mailWaitMinutes: 60 })
    await flagged.call(["schedule", "exec", own])
    expect(flagged.ran(own)).toBe(false)
  })

  it("takes the config file's model and lean start, and --model over the config", async () => {
    const argvOf = (file: string) => (JSON.parse(readFileSync(file, "utf8")) as Schedule).argv
    const configured = gated(() => waitingMail(0), { models: { claude: "haiku" }, leanStart: false })
    const file = await configured.add("--on-new-mail", "mail-triage")
    expect(argvOf(file).join(" ")).toContain("--model haiku")
    expect(argvOf(file)).not.toContain("--strict-mcp-config")
    expect(argvOf(file).join(" ")).toContain("--setting-sources ")

    const flagged = gated(() => waitingMail(0), { models: { claude: "haiku" } })
    const own = await flagged.add("--on-new-mail", "mail-triage", "--model", "opus")
    expect(argvOf(own).join(" ")).toContain("--model opus")
    expect(argvOf(own)).toContain("--strict-mcp-config")
  })

  it("reads the model and lean start from the config file's keys, and ignores a model that reads as a flag", () => {
    expect(
      scheduleLimitsOf({ schedule_model_claude: " opus ", schedule_model_codex: "", schedule_lean_start: false }),
    ).toEqual({ models: { claude: "opus", codex: "" }, leanStart: false })
    expect(scheduleLimitsOf({ schedule_model_claude: "--tools", schedule_lean_start: "no" })).toEqual({})
  })

  it("stores --notify-on and rejects a value it does not know", async () => {
    const { call, add } = gated(() => waitingMail(1))
    const file = await add("--on-new-mail", "mail-triage", "--notify-on", "never")
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ notify: "never" })
    expect(JSON.parse((await call(["schedule", "list"])).out).items[0]).toMatchObject({ notify: "never" })
    const bad = await call([
      "default",
      "schedule",
      "agent",
      "triage",
      "claude",
      "p",
      "--every",
      "5m",
      "--notify-on",
      "x",
    ])
    expect(bad.code).toBe(2)
  })

  it("starts no run once the day's runs cost the daily cap, says so, and starts again the next day", async () => {
    const { call, add } = gated(() => waitingMail(1, 60), { maxCostPerDay: 100 })
    const file = await add("--on-new-mail", "mail-triage", "--max-cost-per-day", "5", "--max-cost", "2")
    const spent = () => JSON.parse(readFileSync(join(file, "..", "spend.json"), "utf8")).usd

    await call(["schedule", "exec", file])
    expect(JSON.parse(readFileSync(join(file, "..", "last.json"), "utf8"))).toMatchObject({ costUsd: 3 })
    await call(["schedule", "exec", file])
    expect(spent()).toBe(6)
    await call(["schedule", "exec", file])
    expect(spent()).toBe(6)
    const listed = JSON.parse((await call(["schedule", "list"])).out).items[0]
    expect(listed).toMatchObject({
      spent_today_usd: 6,
      max_cost_usd: 2,
      max_cost_per_day_usd: 5,
      last: { cost_usd: 3, skipped: { why: expect.stringContaining("$5.00"), reason: "cost.day-cap" } },
    })
    expect(v.safeParse(withLocalTimes(scheduledJob), listed).success).toBe(true)

    const spend = join(file, "..", "spend.json")
    writeFileSync(spend, JSON.stringify({ day: "2000-01-01", usd: 6 }))
    await call(["schedule", "exec", file])
    expect(spent()).toBe(3)
  })

  it("keeps the hourly floor for an agent that is not gated, and refuses a holder name that is not one", async () => {
    const { call } = gated(() => waitingMail(1))
    expect((await call(["schedule", "agent", "x", "claude", "p", "--every", "5m"])).err).toContain(
      "at least 60 minutes",
    )
    const bad = await call([
      "default",
      "schedule",
      "agent",
      "x",
      "claude",
      "p",
      "--every",
      "1h",
      "--on-new-mail",
      "Bad",
    ])
    expect(bad.code).toBe(2)
  })
})

describe.runIf(process.platform !== "win32")("a backfilled run", () => {
  const report = {
    format: "wirecat.report/1",
    kind: "morning-digest",
    date: "2026-11-05",
    sections: [{ kind: "today", items: [{ type: "task", topic: "Смета", due: "2026-11-05", refs: ["task:80"] }] }],
  }
  const backfill = () => {
    const { env, root } = setup()
    const claude = join(root, "bin", "claude")
    // Keeps its stdin beside itself and answers as claude's JSON does, with the run's cost.
    writeFileSync(
      claude,
      `#!${process.execPath}\nconst fs = require("node:fs")\nfs.writeFileSync(__filename + ".input", fs.readFileSync(0))\n` +
        `process.stdout.write(${JSON.stringify(JSON.stringify({ type: "result", result: JSON.stringify(report), total_cost_usd: 0.09 }))})\n`,
    )
    const sent: string[][] = []
    const system: ServerSystem = {
      platform: "linux",
      uid: 501,
      entry: [process.execPath],
      spawn: () => 0,
      pause: async () => {},
      run: async (argv) => {
        sent.push(argv)
        return { code: 0, stdout: "", stderr: "" }
      },
    }
    const file = scheduleFile(env.CHAT_STATE_DIR, "morning-digest")
    mkdirSync(join(file, ".."), { recursive: true })
    writeFileSync(
      file,
      JSON.stringify({
        name: "morning-digest",
        kind: "agent",
        argv: [claude, "-p", "Run the digest.", "--max-budget-usd", "0.5"],
        when: { daily: "08:30" },
        environment: { CHAT_PROFILE: "work" },
        createdAt: "",
        to: ["telegram-bot:personal/user:42"],
      }),
    )
    writeFileSync(join(file, "..", "last.json"), '{"at":"2026-11-08T07:30:00.000Z","exitCode":0,"output":"x"}\n')
    return { env, system, file, claude, sent }
  }

  it("keeps the report under the day's time with backfill set, sends nothing and leaves the last run", async () => {
    const { env, system, file, claude, sent } = backfill()
    const at = new Date("2026-11-05T07:30:00Z")
    const last = await backfillSchedule(app, system, env, file, { at, input: "backfill: 2026-11-05\n" })

    expect(last).toMatchObject({ at: at.toISOString(), exitCode: 0, costUsd: 0.09, report: { leaks: 0 } })
    expect(last.output).toBe(join(file, "..", "runs", "2026-11-05T07-30-00Z.md"))
    expect(JSON.parse(readFileSync(last.output.replace(/\.md$/, ".report.json"), "utf8"))).toMatchObject({
      date: "2026-11-05",
      backfill: true,
    })
    expect(readFileSync(`${claude}.input`, "utf8")).toBe("backfill: 2026-11-05\n")
    expect(sent).toEqual([])
    expect(readFileSync(join(file, "..", "last.json"), "utf8")).toContain('"at":"2026-11-08T07:30:00.000Z"')
    expect(existsSync(join(file, "..", "latest.md")) || existsSync(join(file, "..", "latest.txt"))).toBe(false)
    expect(JSON.parse(readFileSync(join(file, "..", "spend.json"), "utf8")).usd).toBe(0.09)
  })

  it("is not removed by the count of runs kept, which it would otherwise leave first", async () => {
    const { env, system, file } = backfill()
    const old = await backfillSchedule(app, system, env, file, { at: new Date("2026-10-01T07:30:00Z") })
    const runs = join(file, "..", "runs")
    for (let day = 1; day <= 30; day++)
      writeFileSync(join(runs, `2026-10-${String(day + 1).padStart(2, "0")}T08-00-00Z.md`), "x")
    await runSchedule(app, system, env, file)

    expect(existsSync(old.output)).toBe(true)
    expect(existsSync(join(runs, "2026-10-02T08-00-00Z.md"))).toBe(false)
    expect(readdirSync(runs).filter((one) => one.endsWith(".md"))).toHaveLength(31)
  })
})

describe("delivery after a run", () => {
  const routed = (schedule: Partial<Schedule> & Pick<Schedule, "argv">, answer: Partial<Ran> = {}) => {
    const { env, root } = setup()
    for (const name of ["tg", "mail"]) {
      writeFileSync(join(root, "bin", name), "#!/bin/sh\n")
      chmodSync(join(root, "bin", name), 0o755)
    }
    const sent: { argv: string[]; env: NodeJS.ProcessEnv; input?: string }[] = []
    const system: ServerSystem = {
      platform: "linux",
      uid: 501,
      entry: [process.execPath],
      spawn: () => 0,
      pause: async () => {},
      run: async (argv, runEnv, options) => {
        sent.push({ argv, env: runEnv, ...(options?.input === undefined ? {} : { input: options.input }) })
        return argv[0] === "notify-send"
          ? { code: 0, stdout: "", stderr: "" }
          : { code: 0, stdout: "", stderr: "", ...answer }
      },
    }
    const file = scheduleFile(env.CHAT_STATE_DIR, "digest")
    mkdirSync(join(file, ".."), { recursive: true })
    writeFileSync(
      file,
      JSON.stringify({
        name: "digest",
        kind: "agent",
        when: { daily: "08:30" },
        environment: { CHAT_PROFILE: "work", PATH: env.PATH },
        createdAt: "",
        to: ["telegram-bot:personal/user:42", "email:work/me@example.com"],
        ...schedule,
      }),
    )
    const sends = () => sent.filter((one) => one.argv[0] !== "notify-send")
    return { env, system, file, sent, sends }
  }

  it("sends a finished agent's report along each route, after the run and outside its lock", async () => {
    const { env, system, file, sends } = routed({
      argv: [process.execPath, "-e", 'console.log("Today: 3 replies owed")'],
    })
    const last = await runSchedule(app, system, env, file)

    const [bot, mail] = sends()
    expect(bot?.argv.slice(1, 8)).toEqual(["personal", "--json", "--no-input", "bot", "messages", "send", "--html"])
    expect(bot?.argv.slice(-2)).toEqual(["user:42", expect.stringMatching(/^chat digest · .+\nToday: 3 replies owed$/)])
    expect(mail?.argv).toContain("me@example.com")
    expect(mail?.input).toBe("Today: 3 replies owed\n")
    expect(bot?.env.CHAT_READ_ONLY).toBeUndefined()
    expect(last.deliveries).toEqual([
      { to: "telegram-bot:personal/user:42", ok: true },
      { to: "email:work/me@example.com", ok: true },
    ])
    expect(JSON.parse(readFileSync(join(file, "..", "last.json"), "utf8")).deliveries).toHaveLength(2)
  })

  it("renders a report for each route, keeps its terminal text as latest.txt and the document beside the run", async () => {
    const report = {
      format: "wirecat.report/1",
      kind: "morning-digest",
      date: "2026-11-06",
      sections: [
        { kind: "today", items: [{ type: "task", topic: "Смета <офиса>", due: "2026-11-01", refs: ["task:80"] }] },
      ],
    }
    const { env, system, file, sends } = routed({
      argv: [process.execPath, "-e", `console.log(${JSON.stringify(JSON.stringify(report))})`],
    })
    const last = await runSchedule(app, system, env, file, { ownerLanguage: async () => "ru" })

    const [bot, mail] = sends()
    expect(bot?.argv).toContain("--html")
    expect(bot?.argv).not.toContain("--file")
    expect(bot?.argv.at(-1)).toMatch(
      /^☀️ <b>Сводка на пятницу, 6 ноября<\/b>\n\n🔥 <b>Сегодня<\/b>\n⏰ <b>Смета &lt;офиса&gt;/,
    )
    expect(mail?.argv.slice(4)).toEqual([
      "messages",
      "send",
      "--html",
      "--to",
      "me@example.com",
      "--subject",
      "☀️ Сводка на пятницу, 6 ноября",
    ])
    expect(mail?.input).toMatch(/^<div style="max-width:600px;/)
    expect(mail?.input).toContain("Смета &lt;офиса&gt;")
    expect(mail?.input).toContain('href="https://wirecat.dev/o#/v1/task/80"')
    const latest = readFileSync(join(file, "..", "latest.txt"), "utf8")
    expect(latest).toMatch(/^☀️ Сводка на пятницу, 6 ноября\n\n🔥 Сегодня\n⏰ Смета <офиса> — просрочено на/)
    expect(latest).toContain("wirecat://open/v1/task/80")
    const document = readFileSync(last.output.replace(/\.md$/, ".report.json"), "utf8")
    expect(JSON.parse(document)).toMatchObject({
      format: "wirecat.report/1",
      sections: [{ items: [{ refs: ["task:80"] }] }],
    })
    expect(last.report).toEqual({ language: "ru", leaks: 0 })
    expect(JSON.parse(readFileSync(join(file, "..", "last.json"), "utf8")).report).toEqual(last.report)
  })

  it("renders a command's printed report as an agent's, and keeps a plain command's output as text", async () => {
    const report = {
      format: "wirecat.report/1",
      kind: "morning-digest",
      date: "2026-11-06",
      sections: [{ kind: "crm", items: [{ type: "fact", topic: "follow_up deal", detail: "won", refs: [] }] }],
    }
    const { env, system, file, sends } = routed({
      kind: "command",
      argv: [process.execPath, "-e", `console.log(${JSON.stringify(JSON.stringify(report))})`],
      to: ["email:work/me@example.com"],
    })
    // A command runs after the CLI's own entry; none here, so the argv is the whole command.
    const last = await runSchedule(app, { ...system, entry: [] }, env, file, { ownerLanguage: async () => "en" })
    expect(last.output).toMatch(/\.md$/)
    expect(sends()[0]?.input).toMatch(/^<div /)
    // A command's report is the store's data: a title such as follow_up is kept whole.
    expect(sends()[0]?.input).toContain("follow_up deal")
    expect(readFileSync(join(file, "..", "latest.txt"), "utf8")).toContain("🤝 CRM")

    const plain = routed({ kind: "command", argv: [process.execPath, "-e", 'console.log("synced 3")'], to: [] })
    const ran = await runSchedule(app, { ...plain.system, entry: [] }, plain.env, plain.file)
    expect(ran.output).toMatch(/\.log$/)
    expect(existsSync(join(plain.file, "..", "latest.md"))).toBe(false)
  })

  it("mails a report as plain text when the installed mail refuses --html, and records the fallback", async () => {
    const report = {
      format: "wirecat.report/1",
      kind: "morning-digest",
      date: "2026-11-06",
      sections: [{ kind: "today", items: [{ type: "task", topic: "Смета", due: "2026-11-01" }] }],
    }
    const { env, system, file, sends } = routed({
      argv: [process.execPath, "-e", `console.log(${JSON.stringify(JSON.stringify(report))})`],
      to: ["email:work/me@example.com"],
    })
    const stderr = `${JSON.stringify({ error: { code: "validation_error", reason: "input.invalid", message: "unknown option '--html'" } })}\n`
    const older: ServerSystem = {
      ...system,
      run: async (argv, runEnv, options) => {
        const ran = await system.run(argv, runEnv, options)
        return argv[0] !== "notify-send" && argv.includes("--html") ? { code: 2, stdout: "", stderr } : ran
      },
    }
    const last = await runSchedule(app, older, env, file, { ownerLanguage: async () => "ru" })

    const [html, plain] = sends()
    expect(html?.input).toMatch(/^<div /)
    expect(plain?.argv).not.toContain("--html")
    expect(plain?.argv.slice(-2)).toEqual(["--subject", "☀️ Сводка на пятницу, 6 ноября"])
    expect(plain?.input).toMatch(/^☀️ Сводка на пятницу, 6 ноября\n\n🔥 Сегодня\n⏰ Смета — просрочено на/)
    expect(last.deliveries).toEqual([
      { to: "email:work/me@example.com", ok: true, reason: "delivery.html-fallback", error: expect.any(String) },
    ])
  })

  it("sends one line in place of a report that fails its check, never the document", async () => {
    const { env, system, file, sends } = routed({
      argv: [process.execPath, "-e", 'console.log(JSON.stringify({ format: "wirecat.report/1", kind: "x" }))'],
    })
    const last = await runSchedule(app, system, env, file)

    expect(sends().map((one) => one.argv.at(-1))).toEqual([
      "Сводка не собралась: ошибка формата. Подробности в WireCat.",
      "Сводка не собралась: ошибка формата. Подробности в WireCat.",
    ])
    expect(sends()[1]?.input).toBe("Сводка не собралась: ошибка формата. Подробности в WireCat.")
    expect(sends()[1]?.argv).not.toContain("--html")
    expect(last.deliveries?.map((one) => one.reason)).toEqual(["delivery.report-invalid", "delivery.report-invalid"])
    expect(last.report).toMatchObject({ invalid: "kind", reasons: ["delivery.report-invalid"] })
  })

  it("sends a failed run's notice on every route, and nothing when the schedule says never", async () => {
    const stderr = JSON.stringify({ error: { code: "authentication_error", reason: "auth.expired", message: "Анна" } })
    const failing = routed({
      argv: [
        process.execPath,
        "-e",
        `console.log("half a report"); console.error(${JSON.stringify(stderr)}); process.exit(3)`,
      ],
    })
    const last = await runSchedule(app, failing.system, failing.env, failing.file, { ownerLanguage: async () => "ru" })
    const [bot, mail] = failing.sends()
    expect(bot?.argv).toContain("--html")
    expect(bot?.argv).not.toContain("--file")
    expect(bot?.argv.at(-1)).toMatch(
      /^⚠️ <b>Расписание «chat digest» не работает<\/b>\nСбой сегодня в \d\d:\d\d\nПричина: нужно заново войти в аккаунт\nПроверить: chat work doctor\n<a href="https:\/\/wirecat\.dev\/o#\/v1\/sync\/chat">исправить<\/a>$/,
    )
    expect(mail?.argv.slice(-6)).toEqual([
      "send",
      "--html",
      "--to",
      "me@example.com",
      "--subject",
      "⚠️ Расписание «chat digest» не работает",
    ])
    expect(mail?.input).toMatch(/^<div style=/)
    expect(mail?.input).toContain("Причина: нужно заново войти в аккаунт")
    expect(mail?.input).toContain("Проверить: chat work doctor")
    for (const sent of [bot?.argv.join(" "), mail?.input]) {
      expect(sent).not.toContain("half a report")
      expect(sent).not.toContain("Анна")
    }
    expect(last.deliveries?.every((one) => one.ok)).toBe(true)

    const quiet = routed({ argv: [process.execPath, "-e", "process.exit(3)"], notify: "never" })
    await runSchedule(app, quiet.system, quiet.env, quiet.file)
    expect(quiet.sends()).toEqual([])
  })

  describe("the weekly gaps", () => {
    const answer = (gaps: unknown[]) =>
      JSON.stringify({
        format: "wirecat.report/1",
        kind: "morning-digest",
        date: "2026-11-09",
        sections: [{ kind: "today", items: [{ type: "task", topic: "Смета" }] }],
        internal: { gaps },
      })
    const MONDAY = new Date(2026, 10, 9, 8, 30)
    const at = (days: number) => new Date(MONDAY.getTime() + days * 86_400_000)
    const weekBefore = (file: string) => {
      const runs = join(file, "..", "runs")
      mkdirSync(runs, { recursive: true })
      const gap = { what: "Анна Котова ждёт ответа в WhatsApp", refs: ["chat:whatsapp/1001/4004"], section: "owed" }
      for (const [day, gaps] of [
        [-6, [gap]],
        [
          -4,
          [
            { ...gap, what: "Котова ждёт ответа" },
            { what: "Счёт «Вектора» нашёлся поиском", refs: [] },
          ],
        ],
        [-2, [{ what: "счёт Вектора нашёлся поиском!", refs: [] }]],
        [-8, [{ what: "старше недели", refs: [] }]],
      ] as const) {
        const stamp = at(day)
          .toISOString()
          .replaceAll(":", "-")
          .replace(/\.\d+Z$/, "Z")
        writeFileSync(join(runs, `${stamp}.md`), answer([...gaps]))
      }
    }

    it("goes once a week, on the Monday digest's routes, as one message with each gap once", async () => {
      const today = { what: "Котова ждёт ответа в WhatsApp", refs: ["chat:whatsapp/1001/4004"] }
      const { env, system, file, sends } = routed({
        argv: [process.execPath, "-e", `console.log(${JSON.stringify(answer([today]))})`],
      })
      weekBefore(file)
      await runSchedule(app, system, env, file, { now: () => MONDAY, ownerLanguage: async () => "ru" })

      const [, , bot, mail] = sends()
      expect(sends()).toHaveLength(4)
      const text = bot?.argv.at(-1) ?? ""
      expect(text).toMatch(/^🔍 <b>Что сводка нашла сама за неделю<\/b>\n<i>Этого не было в подборке дня · 4 сводки/)
      expect(text.match(/^• /gm)).toHaveLength(2)
      expect(text).toContain("• Котова ждёт ответа в WhatsApp\n<i>в 3 сводках")
      expect(text).toContain("• счёт Вектора нашёлся поиском!\n<i>в 2 сводках")
      expect(text).not.toContain("старше недели")
      expect(mail?.argv.slice(-2)).toEqual(["--subject", "🔍 Что сводка нашла сама за неделю"])
      const record = JSON.parse(readFileSync(join(file, "..", "weekly-gaps.json"), "utf8"))
      expect(record).toMatchObject({ gaps: 2, runs: 4, deliveries: [{ ok: true }, { ok: true }] })

      await runSchedule(app, system, env, file, { now: () => at(0.01), ownerLanguage: async () => "ru" })
      await runSchedule(app, system, env, file, { now: () => at(1), ownerLanguage: async () => "ru" })
      expect(sends()).toHaveLength(8)
      expect(
        sends()
          .slice(4)
          .every((one) => !String(one.argv.at(-1)).startsWith("🔍")),
      ).toBe(true)
    })

    it("waits for a Monday when it never went, and a week whose Monday digest failed gets it the next day", async () => {
      const { env, system, file, sends } = routed({
        argv: [process.execPath, "-e", `console.log(${JSON.stringify(answer([{ what: "пропуск", refs: [] }]))})`],
      })
      await runSchedule(app, system, env, file, { now: () => at(-1), ownerLanguage: async () => "ru" })
      expect(sends()).toHaveLength(2)

      writeFileSync(join(file, "..", "weekly-gaps.json"), JSON.stringify({ at: at(-7).toISOString(), gaps: 1 }))
      await runSchedule(app, system, env, file, { now: () => at(1), ownerLanguage: async () => "ru" })
      expect(sends()).toHaveLength(6)
      expect(sends()[4]?.argv.at(-1)).toMatch(/^🔍 /)
    })

    it("sends nothing for a week without gaps, nor for a digest that is not delivered", async () => {
      const quiet = routed({ argv: [process.execPath, "-e", `console.log(${JSON.stringify(answer([]))})`] })
      await runSchedule(app, quiet.system, quiet.env, quiet.file, { now: () => MONDAY })
      expect(quiet.sends()).toHaveLength(2)
      expect(JSON.parse(readFileSync(join(quiet.file, "..", "weekly-gaps.json"), "utf8"))).toMatchObject({ gaps: 0 })

      const silent = routed({
        argv: [process.execPath, "-e", `console.log(${JSON.stringify(answer([{ what: "пропуск" }]))})`],
        notify: "failures",
      })
      await runSchedule(app, silent.system, silent.env, silent.file, { now: () => MONDAY })
      expect(silent.sends()).toEqual([])
    })
  })

  it("leaves a repeating agent's success at home by default", async () => {
    const { env, system, file, sends } = routed({
      argv: [process.execPath, "-e", 'console.log("ok")'],
      when: { every: 60 },
    })
    await runSchedule(app, system, env, file)
    expect(sends()).toEqual([])
  })

  it("records a failed send without failing the run, keeps no message text, and says so on the desktop", async () => {
    const stderr = `${JSON.stringify({ error: { code: "permission_error", reason: "bot.recipient-not-allowed", message: "chat Secret Family" } })}\n`
    const { env, system, file, sent } = routed(
      { argv: [process.execPath, "-e", 'console.log("ok")'], to: ["telegram-bot:personal/user:42"] },
      { code: 1, stderr },
    )
    const last = await runSchedule(app, system, env, file)

    expect(last.exitCode).toBe(0)
    expect(last.deliveries).toEqual([
      {
        to: "telegram-bot:personal/user:42",
        ok: false,
        reason: "delivery.failed",
        error: "permission_error (bot.recipient-not-allowed)",
      },
    ])
    expect(readFileSync(join(file, "..", "last.json"), "utf8")).not.toContain("Secret Family")
    expect(sent.at(-1)?.argv.at(-1)).toBe("not delivered to telegram-bot:personal/user:42: delivery.failed")
  })

  it("stores --deliver-to as the owner typed it, lists it, and refuses a route it cannot read", async () => {
    const { env } = setup()
    const { system } = machine("linux")
    const added = await call(
      [
        "agent",
        "digest",
        "claude",
        "p",
        "--at",
        "08:30",
        "--deliver-to",
        "telegram-bot:personal/user:42",
        "--deliver-to",
        "email:work/me@example.com",
      ],
      env,
      system,
    )
    expect(added.code, added.err).toBe(0)
    const file = scheduleFile(env.CHAT_STATE_DIR, "digest")
    expect(JSON.parse(readFileSync(file, "utf8")).to).toEqual([
      "telegram-bot:personal/user:42",
      "email:work/me@example.com",
    ])
    const listed = JSON.parse((await call(["list", "--json"], env, system)).out).items[0]
    expect(listed.deliver_to).toEqual(["telegram-bot:personal/user:42", "email:work/me@example.com"])
    expect(v.safeParse(withLocalTimes(scheduledJob), listed).success).toBe(true)

    const bad = await call(
      ["agent", "other", "claude", "p", "--at", "08:30", "--deliver-to", "telegram-bot:personal/Family"],
      env,
      system,
    )
    expect(bad.code).toBe(2)
    expect(bad.err).toContain("never a title")
  })
})

describe("a schedule kept without its timer", () => {
  it("pauses, still runs by hand, skips its timer's start, and resumes", async () => {
    const { env } = setup()
    const { system, ran } = machine("linux")
    expect((await call(["command", "keep", "--at", "08:30", "--", "review"], env, system)).code).toBe(0)
    const units = join(env.XDG_CONFIG_HOME, "systemd", "user")
    const file = scheduleFile(env.CHAT_STATE_DIR, "keep")

    ran.length = 0
    const paused = await call(["pause", "keep", "--json"], env, system)
    expect(JSON.parse(paused.out).item).toMatchObject({ name: "keep", paused: true })
    expect(existsSync(join(units, "chat-schedule-keep.timer"))).toBe(false)
    expect(ran.map(({ argv }) => argv.join(" "))).toContain("systemctl --user disable --now chat-schedule-keep.timer")
    expect(JSON.parse(readFileSync(file, "utf8")).paused).toBe(true)
    expect(JSON.parse((await call(["list", "--json"], env, system)).out).items[0]).toMatchObject({ paused: true })
    const listed = JSON.parse((await call(["list", "--json"], env, system)).out).items[0]
    expect(v.safeParse(withLocalTimes(scheduledJob), listed).success).toBe(true)

    expect((await call(["resume", "keep"], env, system)).code).toBe(0)
    expect(existsSync(join(units, "chat-schedule-keep.timer"))).toBe(true)
    expect(JSON.parse(readFileSync(file, "utf8")).paused).toBeUndefined()

    expect((await call(["pause", "nothing"], env, system)).code).not.toBe(0)
  })
})

describe("schedule run, sent where the owner says", () => {
  const routes = ["telegram-bot:personal/user:42", "email:work/me@example.com"]
  const added = async () => {
    const { env } = setup()
    const { system } = machine("linux")
    const args = routes.flatMap((route) => ["--deliver-to", route])
    await call(["agent", "digest", "claude", "p", "--at", "08:30", ...args], env, system)
    return { env, system }
  }

  it("refuses a route the schedule does not have, and a route with --no-notify", async () => {
    const { env, system } = await added()
    const other = await call(["run", "digest", "--deliver-to", "telegram-bot:personal/user:7"], env, system)
    expect(other.code).toBe(2)
    expect(other.err).toContain("--deliver-to takes only digest's own routes")
    const both = await call(["run", "digest", "--no-notify", "--deliver-to", routes[0] ?? ""], env, system)
    expect(both.err).toContain("--no-notify sends nothing")
  })

  it("sends along only the routes it is given, and none when told so", async () => {
    const { env, root } = setup()
    for (const name of ["tg", "mail"]) {
      writeFileSync(join(root, "bin", name), "#!/bin/sh\n")
      chmodSync(join(root, "bin", name), 0o755)
    }
    const sent: string[][] = []
    const system: ServerSystem = {
      platform: "linux",
      uid: 501,
      entry: [process.execPath],
      spawn: () => 0,
      pause: async () => {},
      run: async (argv) => {
        if (argv[0] !== "notify-send") sent.push(argv)
        return { code: 0, stdout: "", stderr: "" }
      },
    }
    const file = scheduleFile(env.CHAT_STATE_DIR, "digest")
    mkdirSync(join(file, ".."), { recursive: true })
    writeFileSync(
      file,
      JSON.stringify({
        name: "digest",
        kind: "agent",
        when: { daily: "08:30" },
        environment: { CHAT_PROFILE: "work", PATH: env.PATH },
        createdAt: "",
        to: routes,
        argv: [process.execPath, "-e", 'console.log("ok")'],
      }),
    )
    const kept = await runSchedule(app, system, env, file, { routes: [] })
    expect(kept.deliveries).toBeUndefined()
    expect(sent).toEqual([])
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), notify: "failures" }))
    const one = await runSchedule(app, system, env, file, { routes: [routes[1] ?? ""] })
    expect(one.deliveries?.map((delivery) => delivery.to)).toEqual([routes[1]])
  })
})

describe("an agent schedule another tool builds", () => {
  it("refuses times a timer cannot keep, and an agent repeating more often than hourly", () => {
    const { env } = setup()
    const site = { app, system: machine("linux").system, env, profile: "default" }
    const spec = { name: "x", harness: "claude" as const, prompt: "p" }
    expect(() => agentSchedule(site, { ...spec, when: { calendar: [] } })).toThrow("HH:MM")
    expect(() => agentSchedule(site, { ...spec, when: { every: 5 } })).toThrow("at least every 60 minutes")
    expect(agentSchedule(site, { ...spec, when: { calendar: [{ at: "08:30" }, { at: "18:00" }] } }).when).toEqual({
      calendar: [{ at: "08:30" }, { at: "18:00" }],
    })
  })
})
