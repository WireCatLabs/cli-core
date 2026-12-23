import { type ChildProcess, spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { captureStreams } from "@wirecat/cli-base"
import { describe, expect, it, onTestFinished } from "vitest"
import { launchdEnabled, unitScope } from "../../background/units.js"
import type { MessengerAdapter } from "../../ports/messenger.js"
import { FloodMemory } from "../../sends/flood.js"
import { run } from "../program.js"
import { settingsFor } from "../settings.js"
import type { Messenger } from "./context.js"
import { servingProfiles } from "./serve-command.js"
import {
  followUpsPrompt,
  type Ran,
  type Running,
  type ServerOptions,
  type ServerSystem,
  serverCommand,
} from "./server-command.js"

const app = { command: "chat", appName: "chat-cli", envPrefix: "CHAT", description: "A test", version: "1.0.0" }
const messenger: Messenger = {
  app,
  provider: "chat",
  resolveSettings: settingsFor(app).resolveSettings,
  connect: async () => ({}) as MessengerAdapter,
  chatArgument: "a chat",
}

const setup = () => {
  const root = mkdtempSync(join(tmpdir(), "server-"))
  const env = {
    HOME: join(root, "home"),
    XDG_CONFIG_HOME: join(root, "home", ".config"),
    CHAT_STATE_DIR: join(root, "state"),
    MESSAGING_STORE: join(root, "m.db"),
    CHAT_API_HASH: "never-in-a-unit",
    CHAT_TIMEOUT: "30s",
  }
  return { root, env }
}

const lockFile = (env: { CHAT_STATE_DIR: string }, profile = "default") =>
  join(env.CHAT_STATE_DIR, "serve", `${profile}.lock`)
const hold = (env: { CHAT_STATE_DIR: string }, lock: object) => {
  mkdirSync(dirname(lockFile(env)), { recursive: true })
  writeFileSync(lockFile(env), JSON.stringify(lock))
}

/** A real sleeping process, with the environment it was given. */
const sleeper = (env?: NodeJS.ProcessEnv, script = "setTimeout(() => {}, 30000)") => {
  const child = spawn(process.execPath, ["-e", script], { ...(env ? { env } : {}) })
  onTestFinished(() => {
    child.kill()
  })
  return child
}

const machine = (
  platform: NodeJS.Platform,
  {
    answers = {},
    serve = "listens",
  }: { answers?: Record<string, Partial<Ran>>; serve?: "listens" | "dies" | "silent" | "waiting" } = {},
) => {
  const ran: string[][] = []
  const spawned: { argv: string[]; env: NodeJS.ProcessEnv; child: ChildProcess }[] = []
  const system: ServerSystem = {
    platform,
    uid: 501,
    entry: ["/opt/node", "/opt/chat/bin/chat.js"],
    run: async (argv) => {
      ran.push(argv)
      const answer = Object.entries(answers).find(([prefix]) => argv.join(" ").startsWith(prefix))?.[1] ?? {}
      return { code: 0, stdout: "", stderr: "", ...answer }
    },
    spawn: (argv, env, log) => {
      const child = sleeper(env, serve === "dies" ? "" : undefined)
      spawned.push({ argv, env, child })
      mkdirSync(dirname(log), { recursive: true })
      writeFileSync(log, "starting\nno app credentials for profile default\n")
      const startedAt = new Date().toISOString()
      if (serve !== "dies") {
        hold(
          { CHAT_STATE_DIR: env.CHAT_STATE_DIR ?? "" },
          {
            pid: child.pid,
            startedAt,
            ...(serve === "listens" ? { listeningAt: startedAt } : {}),
            ...(serve === "waiting" ? { waiting: { reason: "credentials.unreachable", since: startedAt } } : {}),
          },
        )
      }
      return child.pid ?? 0
    },
    pause: () => sleep(5),
  }
  return { system, ran, spawned }
}

const call = async (
  argv: string[],
  env: NodeJS.ProcessEnv,
  system: ServerSystem,
  tty = false,
  options: ServerOptions = {},
) => {
  const streams = captureStreams()
  const code = await run(
    [...(env.CHAT_PROFILE ? [] : ["default"]), "server", ...argv],
    { app, commands: () => [serverCommand(messenger, options)] },
    { streams, tty, env, system },
  )
  const first = streams.stdout[0]
  const body = !tty && first ? JSON.parse(first) : undefined
  return {
    code,
    body,
    answer: body?.item ?? body,
    text: streams.stdout.join("\n"),
    stderr: streams.stderr.join("\n"),
  }
}

const unitPath = (env: NodeJS.ProcessEnv & { XDG_CONFIG_HOME: string }, profile = "default") =>
  join(env.XDG_CONFIG_HOME, "systemd", "user", `chat-serve-${unitScope(app, profile, env)}.service`)

const showing = (active: string, pid = 0) => ({
  "systemctl --user show": { stdout: `LoadState=loaded\nActiveState=${active}\nSubState=running\nMainPID=${pid}\n` },
})

describe("server without a unit", () => {
  it("**start runs serve in the background, answers once it listens, and stop ends it**", async () => {
    const { env } = setup()
    const { system, spawned } = machine("linux")

    const started = await call(["start", "--json"], env, system)
    expect(started.answer).toMatchObject({ started: true, by: "server", pid: spawned[0]?.child.pid })
    expect(spawned[0]?.argv).toEqual(["serve"])
    expect(spawned[0]?.env).toMatchObject({ CHAT_PROFILE: "default", CHAT_SERVER: "default" })
    expect(spawned[0]?.env.CHAT_TIMEOUT).toBeUndefined()

    expect((await call(["status", "--json"], env, system)).answer).toMatchObject({
      running: true,
      connected: true,
      by: "server",
      unit: { installed: false },
    })
    expect((await call(["start", "--json"], env, system)).answer).toMatchObject({ started: false, running: true })

    const exited = new Promise((resolve) => spawned[0]?.child.on("exit", (_code, signal) => resolve(signal)))
    expect((await call(["stop", "--json"], env, system)).answer).toMatchObject({ stopped: true, by: "server" })
    expect(await exited).toBe("SIGTERM")
    expect((await call(["status", "--json"], env, system)).answer).toMatchObject({ running: false })
    expect((await call(["stop", "--json"], env, system)).answer).toEqual({ profile: "default", stopped: false })
  })

  it("a serve that dies before it listens is reported with its last log lines", async () => {
    const { env } = setup()
    const { code, stderr } = await call(["start"], env, machine("linux", { serve: "dies" }).system)

    expect(code).not.toBe(0)
    expect(stderr).toContain("stopped before it was connected")
    expect(stderr).toContain("no app credentials")
  })

  it("one that never listens ends the wait with a timeout and is left running", async () => {
    const { env } = setup()
    const { code, stderr } = await call(["start"], env, machine("linux", { serve: "silent" }).system)

    expect(code).not.toBe(0)
    expect(stderr).toContain("not connected yet — `chat default server status`, `chat default server logs`")
    expect((await call(["status", "--json"], env, machine("linux").system)).answer).toMatchObject({
      running: true,
      connected: false,
    })
  })

  it("start answers at once when serve waits for a locked keyring, and says so", async () => {
    const { env } = setup()
    const { system, spawned } = machine("linux", { serve: "waiting" })

    const started = await call(["start", "--json"], env, system)

    expect(started.code).toBe(0)
    expect(started.answer).toMatchObject({
      started: true,
      waiting: { reason: "credentials.unreachable", since: expect.any(String) },
    })
    spawned[0]?.child.kill("SIGTERM")
  })

  it("status says a serve is waiting for the keyring, not starting", async () => {
    const { env } = setup()
    const waiting = { reason: "credentials.unreachable", since: "2026-12-14T21:34:11.000Z" }
    hold(env, { pid: process.pid, startedAt: "2026-12-14T21:34:10.000Z", waiting })

    expect((await call(["status", "--json"], env, machine("linux").system)).answer).toMatchObject({
      running: true,
      connected: false,
      waiting,
    })
    expect((await call(["status"], env, machine("linux").system, true)).text).toContain(
      "Waiting for the keyring for profile default",
    )
  })

  it("**stop leaves alone a serve it did not start** — and a PID that now belongs to somebody else", async () => {
    const { env } = setup()
    const stranger = sleeper()
    hold(env, { pid: stranger.pid, startedAt: "2026-09-29T10:00:00.000Z", listeningAt: "2026-09-29T10:00:01.000Z" })

    const { code, stderr } = await call(["stop"], env, machine("linux").system)
    expect(code).not.toBe(0)
    expect(stderr).toContain(`PID ${stranger.pid}`)
    expect(stranger.exitCode).toBeNull()
    expect(stranger.signalCode).toBeNull()
    expect((await call(["status", "--json"], env, machine("linux").system)).answer).toMatchObject({ by: "hand" })
  })

  it("**stop and restart fail while serve still runs**, and restart starts no second one", async () => {
    const { env } = setup()
    const { system, spawned } = machine("linux")
    system.pause = () => sleep(1)
    // Ignores SIGTERM, as a serve whose store compact blocks its event loop does.
    const busy = spawn(
      process.execPath,
      ["-e", "process.on('SIGTERM', () => {}); console.log('up'); setInterval(() => {}, 1000)"],
      { env: { ...env, CHAT_SERVER: "default" } },
    )
    onTestFinished(() => void busy.kill("SIGKILL"))
    await new Promise((resolve) => busy.stdout.once("data", resolve))
    hold(env, { pid: busy.pid, startedAt: "2026-12-23T10:00:00.000Z", listeningAt: "2026-12-23T10:00:01.000Z" })

    for (const verb of ["stop", "restart"]) {
      const { code, stderr, body } = await call([verb, "--json"], env, system)
      expect(code).toBe(9)
      expect(body).toBeUndefined()
      expect(stderr).toContain(`PID ${busy.pid}`)
    }
    expect(spawned).toEqual([])
    expect(busy.exitCode).toBeNull()
  })

  it("logs reads serve's log file", async () => {
    const { env } = setup()
    await call(["start"], env, machine("linux").system)
    expect((await call(["logs", "-n", "1", "--json"], env, machine("linux").system)).answer).toMatchObject({
      items: ["no app credentials for profile default"],
    })
  })

  it("**status names a lock a dead serve left behind**", async () => {
    const { env } = setup()
    hold(env, { pid: 2 ** 22 + 12345, startedAt: "2026-09-29T10:00:00.000Z" })

    const json = await call(["status", "--json"], env, machine("linux").system)
    expect(json.answer).toMatchObject({
      running: false,
      cli_version: "1.0.0",
      stale: { pid: 2 ** 22 + 12345, started_at: "2026-09-29T10:00:00.000Z" },
    })
    expect(json.answer).toHaveProperty("log", expect.stringMatching(/serve\/default\.log$/))
    expect((await call(["status"], env, machine("linux").system, true)).text).toContain("is gone and left its lock")
  })

  it.runIf(process.platform === "linux")(
    "**a crashed serve's PID that went to another process is no serve**: status, stop and start all see that",
    async () => {
      const { env } = setup()
      const stranger = sleeper()
      const lock = { pid: stranger.pid, startedAt: "2026-12-22T10:00:00.000Z", listeningAt: "2026-12-22T10:00:01.000Z" }
      hold(env, { ...lock, process: "00000000-0000-0000-0000-000000000000:1" })
      const { system } = machine("linux")

      expect((await call(["status", "--json"], env, system)).answer).toMatchObject({
        running: false,
        stale: { pid: stranger.pid },
      })
      expect(servingProfiles(app, env)).toEqual([])
      expect((await call(["stop", "--json"], env, system)).answer).toMatchObject({ stopped: false })
      expect((await call(["start", "--json"], env, system)).answer).toMatchObject({ started: true })
      expect(stranger.signalCode).toBeNull()
    },
  )

  it("**status says when the store was last current**, from the stamp serve leaves", async () => {
    const { env } = setup()
    mkdirSync(dirname(lockFile(env)), { recursive: true })
    writeFileSync(join(env.CHAT_STATE_DIR, "serve", "default.current"), '{"at":"2026-11-19T08:30:00.000Z"}\n')

    const json = await call(["status", "--json"], env, machine("linux").system)
    expect(json.answer).toMatchObject({ running: false, current_at: "2026-11-19T08:30:00.000Z" })
    expect((await call(["status"], env, machine("linux").system, true)).text).toContain("The store was current at")
  })

  it("**says when the running serve is older than this CLI**, as max-cli's server status does", async () => {
    const { env } = setup()
    const stale = sleeper()
    hold(env, {
      pid: stale.pid,
      startedAt: "2026-09-29T10:00:00.000Z",
      listeningAt: "2026-09-29T10:00:01.000Z",
      version: "0.9.9",
    })

    const json = await call(["status", "--json"], env, machine("linux").system)
    expect(json.answer).toMatchObject({ running: true, version: "0.9.9" })
    expect(json.body.next).toMatchObject([{ step: "server.restart", command: "server restart" }])
    expect((await call(["status"], env, machine("linux").system, true)).stderr).toContain("chat default server restart")

    expect(servingProfiles(app, env)).toEqual(["default"])
    stale.kill()
    await new Promise((resolve) => stale.on("exit", resolve))
    expect(servingProfiles(app, env)).toEqual([])
    expect(servingProfiles(app, { ...env, CHAT_STATE_DIR: join(env.CHAT_STATE_DIR, "nowhere") })).toEqual([])
  })

  it("**names what the messenger asked this profile to wait for, and a hold on its writes**", async () => {
    const { env } = setup()
    const flood = new FloodMemory(join(env.CHAT_STATE_DIR, "flood", "default.json"))
    flood.remember({ operation: "history", chatId: "42", waitMs: 600_000, providerError: "FLOOD_WAIT" })
    flood.block({ state: "limited", hint: "limited as spam" })

    const json = await call(["status", "--json"], env, machine("linux").system)
    expect(json.answer.flood).toMatchObject({
      deadlines: [{ operation: "history", chat_id: "42", provider_error: "FLOOD_WAIT" }],
      send_block: { state: "limited", hint: "limited as spam" },
    })
    const text = (await call(["status"], env, machine("linux").system, true)).text
    expect(text).toContain("Writes are held until ")
    expect(text).toMatch(/Asked to wait before history in chat 42 until /)
  })

  it("says it in sentences for a person", async () => {
    const { env } = setup()
    const { system } = machine("linux")

    expect((await call(["status"], env, system, true)).text).toBe(
      "Not serving profile default.\nNo unit installed — `chat default server install` adds one, for starting under systemd or launchd.",
    )
    expect((await call(["start"], env, system, true)).text).toMatch(
      /^Started: serving profile default \(PID \d+\), connected since \d\d:\d\d, started by `chat default server start`\.\nIts log: chat default server logs$/,
    )
  })
})

describe("server with a systemd unit", () => {
  it("**install writes the unit under the name tg 0.5.0 gave it and enables it for every login, starting nothing**", async () => {
    const { env } = setup()
    const { CHAT_STATE_DIR: _state, MESSAGING_STORE: _store, ...installed } = env
    const { system, ran } = machine("linux")

    const { answer } = await call(["install", "--json"], installed, system)

    expect(ran).toEqual([
      ["systemctl", "--user", "daemon-reload"],
      ["systemctl", "--user", "enable", "chat-serve-default.service"],
    ])
    expect(answer).toMatchObject({ unit: "chat-serve-default.service", replaced: false, starts_at_login: true })
    expect((await call(["install"], installed, system, true)).text.split("\n").slice(0, 3)).toEqual([
      "Rewrote ~/.config/systemd/user/chat-serve-default.service — it starts at every login, nothing started now.",
      "It runs: /opt/node /opt/chat/bin/chat.js serve",
      "Start it now: chat default server start · never at login: chat default server uninstall",
    ])
  })

  it("**a unit of moved folders is written but not enabled**: a checkout must not start at login on the owner's keyring", async () => {
    const { env } = setup()
    const { system, ran } = machine("linux")

    const { answer } = await call(["install", "--json"], env, system)

    expect(ran).toEqual([])
    expect(answer).toMatchObject({
      unit: `chat-serve-${unitScope(app, "default", env)}.service`,
      path: unitPath(env),
      replaced: false,
      starts_at_login: false,
    })
    const unit = readFileSync(unitPath(env), "utf8")
    expect(unit).toContain('ExecStart="/opt/node" "/opt/chat/bin/chat.js" "serve"')
    expect(unit).toContain('Environment="CHAT_PROFILE=default"')
    expect(unit).toContain(`Environment="CHAT_STATE_DIR=${env.CHAT_STATE_DIR}"`)
    expect(unit).not.toContain("never-in-a-unit")
    expect(unit).toContain("WantedBy=default.target")

    expect((await call(["install"], env, system, true)).text).toBe(
      [
        `Rewrote ~/.config/systemd/user/chat-serve-${unitScope(app, "default", env)}.service — with moved folders it does not start at login, nothing started now.`,
        "It runs: /opt/node /opt/chat/bin/chat.js serve",
        "Start it now: chat default server start · never at login: chat default server uninstall",
        `A daily follow-up review is off. To turn it on: chat default schedule agent follow-ups claude "${followUpsPrompt("chat")}" --at 08:30`,
      ].join("\n"),
    )
  })

  it("**the unit carries PATH and the credential storage**: systemd gives neither, and the program link finds Node on PATH", async () => {
    const { env } = setup()
    const { system } = machine("linux")

    await call(
      ["install", "--json"],
      { ...env, PATH: "./node_modules/.bin:/opt/bin:/usr/bin", WIRECAT_CREDENTIAL_STORAGE: "keyring" },
      system,
    )

    const unit = readFileSync(unitPath(env), "utf8")
    expect(unit).toContain('Environment="PATH=/opt/bin:/usr/bin"')
    expect(unit).toContain('Environment="WIRECAT_CREDENTIAL_STORAGE=keyring"')
  })

  it("**a checkout's unit is not the installed tool's** — only one with no location variables keeps the bare name", async () => {
    const { env } = setup()
    const { CHAT_STATE_DIR: _state, MESSAGING_STORE: _store, ...installed } = env
    const real = join(env.XDG_CONFIG_HOME, "systemd", "user", "chat-serve-default.service")

    await call(["install"], installed, machine("linux").system)
    expect(existsSync(real)).toBe(true)

    const { system, ran } = machine("linux", { answers: showing("inactive") })
    await call(["start"], env, system)
    expect(ran.flat()).not.toContain("chat-serve-default.service")
    expect(unitPath(env)).not.toBe(real)
  })

  it("**alerts the owner once restarts give up**, and only when the owner's alert unit is installed", async () => {
    const { env } = setup()
    const { system } = machine("linux")
    await call(["install"], env, system)
    const plain = readFileSync(unitPath(env), "utf8")
    expect(plain).not.toContain("OnFailure=")
    expect(plain).toContain("Restart=on-failure\nRestartMode=direct\nRestartSec=30\n")
    expect(plain).toMatch(/^\[Unit\]\nDescription=.*\nStartLimitIntervalSec=1800\nStartLimitBurst=20\n\n\[Service\]/)

    writeFileSync(join(env.XDG_CONFIG_HOME, "systemd", "user", "wirecat-alert@.service"), "[Service]\nType=oneshot\n")
    await call(["install"], env, system)
    expect(readFileSync(unitPath(env), "utf8")).toMatch(
      /^\[Unit\]\nDescription=.*\nOnFailure=wirecat-alert@%n\.service\nStartLimitIntervalSec=1800\nStartLimitBurst=20\n\n\[Service\]/,
    )
  })

  it("one unit per profile, and a path's % and $ reach the program unexpanded", async () => {
    const { env } = setup()
    const system = { ...machine("linux").system, entry: ["/opt/node", "/opt/$HOME/100%/chat.js"] }
    await call(["install"], { ...env, CHAT_PROFILE: "work", CHAT_STATE_DIR: "/data/100%$HOME" }, system)

    const unit = readFileSync(unitPath({ ...env, CHAT_STATE_DIR: "/data/100%$HOME" }, "work"), "utf8")
    expect(unit).toContain('Environment="CHAT_PROFILE=work"')
    // systemd.exec(5): in Environment= "the \"$\" character has no special meaning"; in ExecStart= it does.
    expect(unit).toContain('Environment="CHAT_STATE_DIR=/data/100%%$HOME"')
    expect(unit).toContain('"/opt/$$HOME/100%%/chat.js"')
  })

  it("start and stop go through systemctl, and status names the unit as the holder of the lock", async () => {
    const { env } = setup()
    const { system, ran } = machine("linux", {
      answers: {
        ...showing("active", process.pid),
        "systemctl --user start": { stdout: "" },
      },
    })
    await call(["install"], env, system)
    system.run = async (argv) => {
      ran.push(argv)
      if (argv.join(" ") === `systemctl --user start chat-serve-${unitScope(app, "default", env)}.service`) {
        hold(env, { pid: process.pid, startedAt: "2026-09-29T10:00:00.000Z", listeningAt: "2026-09-29T10:00:02.000Z" })
      }
      const shown = argv[2] === "show" ? showing("active", process.pid)["systemctl --user show"].stdout : ""
      return { code: 0, stdout: shown, stderr: "" }
    }

    expect((await call(["start", "--json"], env, system)).answer).toMatchObject({ started: true, by: "unit" })
    const unitName = `chat-serve-${unitScope(app, "default", env)}.service`
    const lines = ran.map((argv) => argv.join(" "))
    const cleared = lines.lastIndexOf(`systemctl --user reset-failed ${unitName}`)
    expect(cleared).toBeGreaterThanOrEqual(0)
    expect(lines.slice(cleared + 1, cleared + 3)).toEqual([
      "systemctl --user daemon-reload",
      `systemctl --user start ${unitName}`,
    ])
    expect((await call(["status", "--json"], env, system)).answer).toMatchObject({
      running: true,
      by: "unit",
      unit: { installed: true, active: true, detail: "active (running)" },
    })
    expect((await call(["status"], env, system, true)).text).toContain(
      `under systemd (chat-serve-${unitScope(app, "default", env)}.service)`,
    )
    expect((await call(["stop", "--json"], env, system)).answer).toMatchObject({ stopped: true, by: "unit" })
    expect(ran.at(-1)).toEqual(["systemctl", "--user", "stop", `chat-serve-${unitScope(app, "default", env)}.service`])
  })

  it("a failing systemctl is reported with what it said, and a failed reset-failed does not stop the start", async () => {
    const { env } = setup()
    const { system } = machine("linux", {
      answers: {
        "systemctl --user reset-failed": { code: 1, stderr: "Unit not loaded." },
        "systemctl --user start": { code: 1, stderr: "Unit not found." },
      },
    })
    await call(["install"], env, system)

    const { code, stderr } = await call(["start"], env, system)
    expect(code).not.toBe(0)
    expect(stderr).toContain("Unit not found.")
  })

  it("status says whether the unit starts at login", async () => {
    const { env } = setup()
    await call(["install"], env, machine("linux").system)
    const shown = (fileState: string) =>
      machine("linux", {
        answers: {
          "systemctl --user show": {
            stdout: `LoadState=loaded\nActiveState=inactive\nSubState=dead\nMainPID=0\nUnitFileState=${fileState}\n`,
          },
        },
      }).system

    const enabled = await call(["status", "--json"], env, shown("enabled"))
    expect(enabled.answer).toMatchObject({ starts_at_login: true, unit: { enabled: true } })
    const disabled = await call(["status"], env, shown("disabled"), true)
    expect(disabled.text).toContain("does not start at login — `chat default server install` turns that on.")
  })

  it("uninstall refuses while the unit runs, and disables and removes it once stopped", async () => {
    const { env } = setup()
    await call(["install"], env, machine("linux").system)

    const refused = await call(["uninstall"], env, machine("linux", { answers: showing("active", 42) }).system)
    expect(refused.code).not.toBe(0)
    expect(refused.stderr).toContain("the unit is running — `chat default server stop` first")
    expect(existsSync(unitPath(env))).toBe(true)

    const stopped = machine("linux", { answers: showing("inactive") })
    const removed = await call(["uninstall", "--json"], env, stopped.system)
    expect(removed.answer).toMatchObject({ removed: true })
    expect(stopped.ran.at(-1)).toEqual([
      "systemctl",
      "--user",
      "disable",
      `chat-serve-${unitScope(app, "default", env)}.service`,
    ])
    expect(existsSync(unitPath(env))).toBe(false)
  })

  it("**stop and uninstall see a unit systemd is about to start again**", async () => {
    const { env } = setup()
    const { system, ran } = machine("linux", {
      answers: {
        "systemctl --user show": {
          stdout: "LoadState=loaded\nActiveState=activating\nSubState=auto-restart\nMainPID=0\n",
        },
      },
    })
    await call(["install"], env, system)

    const uninstalled = await call(["uninstall"], env, system)
    expect(uninstalled.code).not.toBe(0)
    expect(existsSync(unitPath(env))).toBe(true)

    expect((await call(["stop", "--json"], env, system)).answer).toMatchObject({ stopped: true, by: "unit" })
    expect(ran).toContainEqual(["systemctl", "--user", "stop", `chat-serve-${unitScope(app, "default", env)}.service`])
  })

  it("logs asks the journal for the unit's last lines", async () => {
    const { env } = setup()
    const { system, ran } = machine("linux", { answers: { journalctl: { stdout: "one\ntwo\n" } } })
    await call(["install"], env, system)

    expect((await call(["logs", "-n", "2", "--json"], env, system)).answer).toMatchObject({ items: ["one", "two"] })
    expect(ran.at(-1)).toEqual([
      "journalctl",
      "--user",
      "-u",
      `chat-serve-${unitScope(app, "default", env)}.service`,
      "-n",
      "2",
      "--no-pager",
    ])
  })
})

describe("server logs for a person", () => {
  it("reads a log record as its time, severity and body, and any other line as it is", async () => {
    const { env } = setup()
    const record = JSON.stringify({
      time: "2026-10-13T08:00:00.000Z",
      severity: "warn",
      body: "a reply rule failed: rate_limited",
      runId: "r",
      command: "serve",
      attributes: { event: "warning" },
      resource: { service: "chat", version: "1.0.0" },
    })
    const { system } = machine("linux", {
      answers: { journalctl: { stdout: `Oct 13 tg[1]: ${record}\n{"profile":"default"}\n` } },
    })
    await call(["install"], env, system)

    expect((await call(["logs", "-n", "2"], env, system, true)).text).toBe(
      'Oct 13 tg[1]: 2026-10-13T08:00:00.000Z warn  a reply rule failed: rate_limited\n{"profile":"default"}',
    )
  })
})

describe("server with a launchd agent", () => {
  it("install writes an agent and enables it for every login; start loads it now", async () => {
    const { env } = setup()
    const { system, ran } = machine("darwin", { answers: { "launchctl print": { code: 113 } } })
    const path = join(
      env.HOME,
      "Library",
      "LaunchAgents",
      `chat-cli.serve.${unitScope(app, "default", env, ".")}.plist`,
    )

    expect((await call(["install", "--json"], env, system)).answer).toMatchObject({
      unit: `chat-cli.serve.${unitScope(app, "default", env, ".")}`,
      path,
    })
    expect(ran).toEqual([])
    const { CHAT_STATE_DIR: _state, MESSAGING_STORE: _store, ...installed } = env
    await call(["install"], installed, system)
    expect(ran).toEqual([["launchctl", "enable", "gui/501/chat-cli.serve.default"]])
    const plist = readFileSync(path, "utf8")
    expect(plist).not.toContain("<key>Disabled</key>")
    expect(plist).toContain(`<string>${join(env.CHAT_STATE_DIR, "serve", "default.log")}</string>`)
    expect(existsSync(join(env.CHAT_STATE_DIR, "serve"))).toBe(true)

    ran.length = 0
    await call(["start"], env, system)
    expect(ran.filter((argv) => !argv[1]?.startsWith("print"))).toEqual([
      ["launchctl", "enable", `gui/501/chat-cli.serve.${unitScope(app, "default", env, ".")}`],
      ["launchctl", "bootstrap", "gui/501", path],
    ])
  })

  it("status reads launchctl print and its overrides; stop only unloads, and uninstall disables", async () => {
    const { env } = setup()
    const label = `chat-cli.serve.${unitScope(app, "default", env, ".")}`
    const { system, ran } = machine("darwin", {
      answers: {
        "launchctl print-disabled": { stdout: `disabled services = {\n\t"${label}" => disabled\n}\n` },
        "launchctl print gui": { stdout: "\tstate = running\n\tpid = 77\n" },
      },
    })
    await call(["install"], env, system)

    expect((await call(["status", "--json"], env, system)).answer).toMatchObject({
      starts_at_login: false,
      unit: { loaded: true, active: true, enabled: false, pid: 77 },
    })
    await call(["stop"], env, system)
    expect(ran.at(-1)).toEqual(["launchctl", "bootout", `gui/501/${label}`])

    const stopped = machine("darwin", { answers: { "launchctl print gui": { code: 113 } } })
    await call(["uninstall"], env, stopped.system)
    expect(stopped.ran.at(-1)).toEqual(["launchctl", "disable", `gui/501/${label}`])
  })

  it("an agent with no override is enabled; older macOS writes true for disabled", () => {
    expect(launchdEnabled("disabled services = {\n}\n", "a.b")).toBe(true)
    expect(launchdEnabled('\t"a.b" => true\n\t"a.bc" => false\n', "a.b")).toBe(false)
    expect(launchdEnabled('\t"a.b" => enabled\n', "a.b")).toBe(true)
  })
})

it("where there is neither, install is refused and start still runs serve in the background", async () => {
  const { env } = setup()
  const refused = await call(["install"], env, machine("win32").system)
  expect(refused.code).not.toBe(0)
  expect(refused.stderr).toContain("`chat default server start`")

  expect((await call(["start", "--json"], env, machine("win32").system)).answer).toMatchObject({ started: true })
})

describe("a CLI's own server process", () => {
  /** max's shape: the server answers for itself, and one a command started gives way to a start by hand. */
  const own = (first?: Running) => {
    let now = first
    const launched: { args: string[]; env: Record<string, string> }[] = []
    const stopped: number[] = []
    const options: ServerOptions = {
      idle: true,
      serveArgv: ["--no-record", "serve"],
      unit: { purpose: "hold one connection", noRestartOn: [4, 8, 11] },
      process: () => ({
        probe: async () => now,
        launch: (args, env) => {
          launched.push({ args, env })
          const child = sleeper()
          now = { pid: child.pid ?? 0, startedAt: new Date().toISOString(), connected: true }
          return child.pid ?? 0
        },
        stop: async (running) => {
          stopped.push(running.pid)
          now = undefined
        },
      }),
    }
    return { options, launched, stopped }
  }

  it("**start takes the place of a server a command started**, and passes --idle on", async () => {
    const { env } = setup()
    const { options, launched } = own({
      pid: process.pid,
      startedAt: "2026-10-01T10:00:00.000Z",
      connected: true,
      byCommand: true,
    })

    const { answer } = await call(["start", "--idle", "30m", "--json"], env, machine("linux").system, false, options)
    expect(answer).toMatchObject({ started: true, by: "server" })
    expect(answer.pid).not.toBe(process.pid)
    expect(launched).toEqual([{ args: ["--idle", "30m"], env: { CHAT_SERVER: "default" } }])
  })

  it("leaves alone a server started by hand, and stop goes through the CLI's own way", async () => {
    const { env } = setup()
    const stranger = sleeper()
    const { options, launched, stopped } = own({
      pid: stranger.pid ?? 0,
      startedAt: "2026-10-01T10:00:00.000Z",
      connected: true,
    })

    expect((await call(["start", "--json"], env, machine("linux").system, false, options)).answer).toMatchObject({
      started: false,
      running: true,
    })
    expect(launched).toEqual([])
    stranger.kill()
    expect((await call(["stop", "--json"], env, machine("linux").system, false, options)).answer).toMatchObject({
      stopped: true,
      by: "hand",
    })
    expect(stopped).toEqual([stranger.pid])
  })

  it("--idle is only there for a CLI that asks for it", async () => {
    const { env } = setup()
    expect((await call(["start", "--idle", "30m"], env, machine("linux").system)).code).not.toBe(0)
    expect((await call(["start", "--idle", "soon"], env, machine("linux").system, false, own().options)).code).toBe(2)
  })

  it("**its unit does not restart after a refused login** — systemd leaves out the codes, launchd does not restart", async () => {
    const { env } = setup()
    const { options } = own()
    await call(["install"], env, machine("linux").system, false, options)
    const unit = readFileSync(unitPath(env), "utf8")
    expect(unit).toContain("Description=chat serve — hold one connection (profile default)")
    expect(unit).toContain("RestartPreventExitStatus=4 8 11")
    expect(unit).toContain('"/opt/chat/bin/chat.js" "--no-record" "serve"')

    await call(["install"], env, machine("darwin").system, false, options)
    const agent = readFileSync(
      join(env.HOME, "Library", "LaunchAgents", `chat-cli.serve.${unitScope(app, "default", env, ".")}.plist`),
      "utf8",
    )
    expect(agent).not.toContain("KeepAlive")
  })

  it("**status says a unit stopped for good on a refused login**, and what to run", async () => {
    const { env } = setup()
    const { options } = own()
    const failed =
      "LoadState=loaded\nActiveState=failed\nSubState=failed\nMainPID=0\nExecMainCode=1\nExecMainStatus=4\n"
    const { system } = machine("linux", { answers: { "systemctl --user show": { stdout: failed } } })
    await call(["install"], env, system, false, options)

    expect((await call(["status", "--json"], env, system, false, options)).answer).toMatchObject({
      running: false,
      stopped: { exit_code: 4, reason: "authentication_error", restarts: false },
      unit: { active: false, exit_code: 4 },
    })
    const said = (await call(["status"], env, system, true, options)).text
    expect(said).toContain("the login is no longer valid")
    expect(said).toContain("`chat default session start`, then `chat default server start`")
    expect(said).not.toContain("The unit failed")

    const darwin = machine("darwin", {
      answers: { "launchctl print": { stdout: "\tstate = not running\n\tlast exit code = 8\n" } },
    }).system
    await call(["install"], env, darwin, false, options)
    expect((await call(["status"], env, darwin, true, options)).text).toContain(
      "It stopped with rate_limited, which a restart would not fix, so it will not restart by itself — `chat default server logs`, then `chat default server start`",
    )
  })

  it("a crash whose signal number matches a code is not read as that exit", async () => {
    const { env } = setup()
    const { options } = own()
    const killed =
      "LoadState=loaded\nActiveState=activating\nSubState=auto-restart\nMainPID=0\nExecMainCode=2\nExecMainStatus=11\n"
    const { system } = machine("linux", { answers: { "systemctl --user show": { stdout: killed } } })
    await call(["install"], env, system, false, options)

    const status = await call(["status", "--json"], env, system, false, options)
    expect(status.answer.stopped).toBeUndefined()
    expect(status.answer.unit.exit_code).toBeUndefined()
  })

  it("status says nothing of the kind for an exit a restart may fix", async () => {
    const { env } = setup()
    const failed =
      "LoadState=loaded\nActiveState=failed\nSubState=failed\nMainPID=0\nExecMainCode=1\nExecMainStatus=4\n"
    const { system } = machine("linux", { answers: { "systemctl --user show": { stdout: failed } } })
    await call(["install"], env, system)

    const status = await call(["status", "--json"], env, system)
    expect(status.answer.stopped).toBeUndefined()
    expect((await call(["status"], env, system, true)).text).toContain("The unit failed — `chat default server logs`.")
  })
})
