import { existsSync, rmSync } from "node:fs"
import { join } from "node:path"
import { CliError, EXIT_CODES, exitCodeFor, resolvePaths, writeSecurely } from "@wirecat/cli-base"
import { annotate } from "@wirecat/cli-base/commands"
import type { NextStep } from "@wirecat/cli-base/standards"
import { Command } from "commander"
import { holderRuns, lockPath, readCurrent, readLock } from "../../background/lock.js"
import { alive, carries, endsWithin } from "../../background/processes.js"
import { type ServerSystem, thisMachine } from "../../background/system.js"
import {
  locationVariables,
  platformFor,
  readableLog,
  tail,
  type Unit,
  unitCredentialStorage,
  unitSearchPath,
} from "../../background/units.js"
import { parseDuration } from "../../domain/duration.js"
import type { AppIdentity } from "../../ports/app.js"
import { FloodMemory, floodPathFor, holdEnd } from "../../sends/flood.js"
import { type BaseEnvironment, environmentOf } from "../context.js"
import { destroysNothing, grantsAuthority, LOCAL_READ, LOCAL_WRITE } from "../effects.js"
import { itemOf, renderAnswer, snakeKeys } from "../envelope.js"
import { nextStep } from "../steps.js"
import { upkeepCommand } from "../upkeep.js"
import { wholeList } from "./chat-answers.js"
import { type Messenger, type MessengerContext, messengerContext } from "./context.js"

export type { Ran, ServerSystem } from "../../background/system.js"

export const followUpsPrompt = (command: string) =>
  `Run the daily follow-up review: read \`${command} skill show follow-ups\` and follow it. Draft replies; never send.`

/** How many looks, a pause apart, `start` gives `serve` to connect — about 30 seconds on a real machine. */
const LOOKS = 120
/**
 * The same for `stop`, about 20 seconds: more than a serve takes to close (`SHUTDOWN_GRACE_MS`), and less than the
 * command's own 30, so an answer names the process that still runs.
 */
const STOP_LOOKS = 80

type By = "unit" | "server" | "hand" | "command"

/** A running server, as its CLI can tell. */
export interface Running {
  pid: number
  startedAt: string
  connected: boolean
  connectedAt?: string
  version?: string
  /** Up but not connected: the keyring is locked, and it looks again by itself. */
  waiting?: { reason: string; since: string }
  /** The server says a command that needed it started it (max); `start` takes its place. */
  byCommand?: boolean
}

/** How a CLI finds, starts and stops its server. Without one, `server` uses tg's: the lock file and a signal. */
export interface ServerProcess {
  probe: () => Promise<Running | undefined>
  /** Starts `serve` apart from this process with `args` and the variables in `env` added; its PID. Throws when it cannot start now. */
  launch: (args: string[], env: Record<string, string>) => number
  /** Asks it to stop; `server` then waits for its PID to be gone. */
  stop: (running: Running) => Promise<void>
}

export interface ServerOptions {
  process?: (context: MessengerContext, system: ServerSystem, logPath: string) => ServerProcess
  /** Where a server started without a unit writes its log. tg's: `<state>/serve/<profile>.log`. */
  logPath?: (context: MessengerContext) => string
  /** The words after the CLI's own entry that run `serve` in the foreground — what a unit runs. */
  serveArgv?: string[]
  /** `start` and `restart` take `--idle <duration>` and hand it to `serve`. */
  idle?: boolean
  unit?: Pick<Unit, "purpose" | "noRestartOn">
}

/** A person reads paths under their home as `~/…`. */
const tilde = (path: string, env: NodeJS.ProcessEnv) =>
  env.HOME && path.startsWith(`${env.HOME}/`) ? `~${path.slice(env.HOME.length)}` : path

/** Local time, and the date too when it is not today. */
const clock = (iso: string) => {
  const when = new Date(iso)
  const time = when.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })
  return when.toDateString() === new Date().toDateString() ? time : `${when.toLocaleDateString("sv-SE")} ${time}`
}

const lockProcess =
  (app: AppIdentity, marker: string, serveArgv: string[]) =>
  (context: MessengerContext, system: ServerSystem, logPath: string): ServerProcess => ({
    probe: async () => {
      const held = readLock(lockPath(app, context.profile, context.env))
      if (!held || !holderRuns(held)) return undefined
      return {
        pid: held.pid,
        startedAt: held.startedAt,
        connected: held.listeningAt !== undefined,
        ...(held.listeningAt ? { connectedAt: held.listeningAt } : {}),
        ...(held.version ? { version: held.version } : {}),
        ...(held.waiting && held.listeningAt === undefined ? { waiting: held.waiting } : {}),
      }
    },
    launch: (args, env) => {
      // A shell's --timeout default would end a server meant to outlive the shell.
      const { [`${app.envPrefix}_TIMEOUT`]: _timeout, ...inherited } = context.env
      return system.spawn(
        [...serveArgv, ...args],
        { ...inherited, [`${app.envPrefix}_PROFILE`]: context.profile, ...env },
        logPath,
      )
    },
    stop: async ({ pid }) => {
      if (!carries(pid, marker)) {
        throw new CliError(
          "validation_error",
          `serve for profile ${context.profile} (PID ${pid}) was not started by \`${app.command} ${context.profile} server start\` — stop it where it runs`,
        )
      }
      process.kill(pid, "SIGTERM")
    },
  })

/**
 * `serve` in the background: `start`, `stop`, `restart`, `status`, `logs`. Without a unit, `start`
 * runs `serve` as a process of its own; with one — `install`, a systemd user unit or a launchd
 * agent — it goes through systemd or launchd. **Nothing starts now until `start` is typed**:
 * `install` writes the file and enables it, so it starts with every session from the next login (or boot,
 * under linger) until `uninstall`. What the server does stays each CLI's; `options.process` says how to find,
 * start and stop it.
 */
export const serverCommand = upkeepCommand((messenger: Messenger, options: ServerOptions = {}): Command => {
  const { app } = messenger
  const command = new Command("server")
    .summary("manage this profile's background server")
    .description(
      `\`${app.command} serve\` in the background: start, stop, restart, status, logs; install adds a systemd or launchd unit`,
    )
  const marker = (profile: string) => `${app.envPrefix}_SERVER=${profile}`
  const serveArgv = options.serveArgv ?? ["serve"]

  const prepare = (self: Command) => {
    const context = messengerContext(self, messenger)
    const system =
      environmentOf<BaseEnvironment & { system?: ServerSystem }>(self).system ?? thisMachine(context.env.HOME)
    const platform = platformFor(app, system, context.env)
    const state = resolvePaths({ appName: app.appName, prefix: app.envPrefix, env: context.env }).state
    const logPath = options.logPath?.(context) ?? join(state, "serve", `${context.profile}.log`)
    const unit = platform.unit({
      profile: context.profile,
      command: [...system.entry, ...serveArgv],
      environment: {
        [`${app.envPrefix}_PROFILE`]: context.profile,
        ...locationVariables(app, context.env),
        ...unitSearchPath(context.env),
        ...unitCredentialStorage(context.env),
      },
      logPath,
      ...options.unit,
    })
    const server = (options.process ?? lockProcess(app, marker(context.profile), serveArgv))(context, system, logPath)
    const each = async (argvs: string[][]) => {
      for (const argv of argvs) {
        const ran = await system.run(argv, context.env)
        if (ran.code !== 0) throw new CliError("configuration_error", `${argv.join(" ")} failed: ${ran.stderr.trim()}`)
      }
    }
    const say = (value: object, lines: string[], next: NextStep[] = []) =>
      renderAnswer(self, context, itemOf(snakeKeys(value), { next }), () => lines.join("\n"))
    return { context, system, platform, unit, server, each, say }
  }
  type Prepared = ReturnType<typeof prepare>

  const installed = (unit: Unit) => {
    if (!existsSync(unit.path)) {
      throw new CliError(
        "not_found",
        `no unit for profile ${unit.profile} — \`${app.command} ${unit.profile} server install\` writes it`,
      )
    }
  }

  const byOf = async ({ platform, unit }: Prepared, running: Running): Promise<By> => {
    if (existsSync(unit.path) && (await platform.state(unit)).pid === running.pid) return "unit"
    if (running.byCommand) return "command"
    return carries(running.pid, marker(unit.profile)) ? "server" : "hand"
  }

  const how = (by: By, unit: Unit) =>
    by === "unit"
      ? `under ${unit.path.endsWith(".plist") ? "launchd" : "systemd"} (${unit.name})`
      : by === "server"
        ? `started by \`${app.command} ${unit.profile} server start\``
        : by === "command"
          ? `started by a ${app.command} command that needed it — it stops once unused`
          : `started by hand — \`${app.command} ${unit.profile} server stop\` leaves it alone`

  const start = async (prepared: Prepared, args: string[]) => {
    const { system, platform, unit, server, each, say } = prepared
    const before = await server.probe()
    if (before && !before.byCommand) {
      say({ profile: unit.profile, started: false, running: true, pid: before.pid, startedAt: before.startedAt }, [
        `Already serving profile ${unit.profile} since ${clock(before.startedAt)} (PID ${before.pid}).`,
      ])
      return
    }
    let by: By
    let spawned: number | undefined
    if (existsSync(unit.path)) {
      for (const argv of platform.clear?.(unit) ?? []) await system.run(argv, prepared.context.env)
      await each(platform.start(unit))
      by = "unit"
    } else {
      const [name = "", value = ""] = marker(unit.profile).split("=")
      spawned = server.launch(args, { [name]: value })
      by = "server"
    }
    for (let look = 0; look < LOOKS; look++) {
      const now = await server.probe()
      // A server a command started answers until the new one takes its place.
      if (now?.connected && now.pid !== before?.pid) {
        say(
          {
            profile: unit.profile,
            started: true,
            by,
            pid: now.pid,
            startedAt: now.startedAt,
            ...(now.connectedAt ? { connectedAt: now.connectedAt } : {}),
            log: unit.logPath,
          },
          [
            `Started: serving profile ${unit.profile} (PID ${now.pid}), connected${now.connectedAt ? ` since ${clock(now.connectedAt)}` : ""}, ${how(by, unit)}.`,
            `Its log: ${app.command} ${unit.profile} server logs`,
          ],
        )
        return
      }
      if (now?.waiting && now.pid !== before?.pid) {
        say(
          {
            profile: unit.profile,
            started: true,
            by,
            pid: now.pid,
            startedAt: now.startedAt,
            waiting: now.waiting,
            log: unit.logPath,
          },
          [
            `Started profile ${unit.profile} (PID ${now.pid}), but the keyring is locked (${now.waiting.reason}): serve waits and connects by itself once it is unlocked (log in to the desktop session), ${how(by, unit)}.`,
            `Its log: ${app.command} ${unit.profile} server logs`,
          ],
        )
        return
      }
      const gone = spawned !== undefined ? !alive(spawned) : look > 8 && !(await platform.state(unit)).active
      if (gone) {
        const last = readableLog(by === "unit" ? await platform.logs(unit, 5) : tail(unit.logPath, 5)).trim()
        throw new CliError("provider_unavailable", `serve stopped before it was connected${last ? `:\n${last}` : ""}`)
      }
      await system.pause()
    }
    throw new CliError(
      "timeout",
      `serve is running but not connected yet — \`${app.command} ${unit.profile} server status\`, \`${app.command} ${unit.profile} server logs\``,
    )
  }

  const stop = async (prepared: Prepared) => {
    const { platform, unit, server, each, say, system } = prepared
    const state = existsSync(unit.path) ? await platform.state(unit) : undefined
    if (state?.active || state?.pending) {
      await each(platform.stop(unit))
      say({ profile: unit.profile, stopped: true, by: "unit" }, [`Stopped ${unit.name}.`])
      return
    }
    const running = await server.probe()
    if (!running) {
      say({ profile: unit.profile, stopped: false }, [`Nothing to stop: profile ${unit.profile} is not being served.`])
      return
    }
    const by = await byOf(prepared, running)
    await server.stop(running)
    if (!(await endsWithin(running.pid, STOP_LOOKS, system.pause)))
      throw new CliError(
        "timeout",
        `serve for profile ${unit.profile} (PID ${running.pid}) was told to stop and still runs; it stops once it is ` +
          `done with what it does now, a store compact for one — \`${app.command} ${unit.profile} server status\``,
      )
    say({ profile: unit.profile, stopped: true, by, pid: running.pid }, [
      `Stopped serving profile ${unit.profile} (PID ${running.pid}).`,
    ])
  }

  const idleArgs = (self: Command): string[] => {
    const { idle } = self.opts<{ idle?: string }>()
    if (idle === undefined) return []
    parseDuration(idle, "--idle")
    return ["--idle", idle]
  }
  const withIdle = (sub: Command) =>
    options.idle ? sub.option("--idle <duration>", "stop after this long with nobody using it — 15m, 1h") : sub

  withIdle(
    destroysNothing(
      annotate(command.command("start"), {
        effects: LOCAL_WRITE,
        examples: [`${app.command} personal server start`],
      }),
    )
      .summary("start this profile's background server")
      .description(
        "start serve in the background — through the unit if one is installed — and answer once it connects",
      ),
  ).action(async function (this: Command) {
    await start(prepare(this), idleArgs(this))
  })

  destroysNothing(
    annotate(command.command("stop"), {
      effects: LOCAL_WRITE,
      examples: [`${app.command} personal server stop`],
    }),
  )
    .description("stop this profile's serve — through the unit if it runs under one")
    .action(async function (this: Command) {
      await stop(prepare(this))
    })

  withIdle(
    destroysNothing(
      annotate(command.command("restart"), {
        effects: LOCAL_WRITE,
        examples: [`${app.command} personal server restart`],
      }),
    ).description("stop it and start it again"),
  ).action(async function (this: Command) {
    const args = idleArgs(this)
    const prepared = prepare(this)
    await stop({ ...prepared, say: () => {} })
    await start(prepared, args)
  })

  annotate(command.command("status"), { effects: LOCAL_READ, examples: [`${app.command} personal server status`] })
    .summary("this profile's background-server status")
    .description("whether serve runs for this profile, since when, who started it, and the unit if there is one")
    .action(async function (this: Command) {
      const prepared = prepare(this)
      const { context, platform, unit, server, say } = prepared
      const isInstalled = existsSync(unit.path)
      const state = isInstalled ? await platform.state(unit) : { loaded: false, active: false }
      const held = await server.probe()
      const by = held ? await byOf(prepared, held) : null
      const left = held ? undefined : readLock(lockPath(app, unit.profile, context.env))
      const currentAt = readCurrent(lockPath(app, unit.profile, context.env))
      // An update leaves a running serve on the old code.
      const outdated = held?.version !== undefined && held.version !== app.version
      const gaveUp =
        !held && !state.active && state.exitCode !== undefined && unit.noRestartOn?.includes(state.exitCode)
          ? state.exitCode
          : undefined
      const gaveUpReason =
        gaveUp === undefined ? undefined : Object.entries(EXIT_CODES).find(([, code]) => code === gaveUp)?.[0]
      const flood = new FloodMemory(floodPathFor(app, unit.profile, context.env)).read()
      const startsAtLogin = isInstalled && state.enabled === true
      const unitLine = isInstalled
        ? `Unit: ${tilde(unit.path, context.env)} — ${state.detail ?? (state.active ? "active" : "inactive")}, ${
            startsAtLogin
              ? "starts at login."
              : `does not start at login — \`${app.command} ${unit.profile} server install\` turns that on.`
          }`
        : `No unit installed — \`${app.command} ${unit.profile} server install\` adds one, for starting under systemd or launchd.`
      say(
        {
          profile: unit.profile,
          running: held !== undefined,
          ...(held
            ? {
                pid: held.pid,
                startedAt: held.startedAt,
                connected: held.connected,
                ...(held.connectedAt ? { connectedAt: held.connectedAt } : {}),
                ...(held.waiting ? { waiting: held.waiting } : {}),
                by,
              }
            : {}),
          ...(held?.version ? { version: held.version } : {}),
          cliVersion: app.version,
          log: isInstalled && unit.path.endsWith(".service") ? `journalctl --user -u ${unit.name}` : unit.logPath,
          ...(left ? { stale: { pid: left.pid, startedAt: left.startedAt } } : {}),
          ...(currentAt ? { currentAt } : {}),
          ...(gaveUp !== undefined
            ? { stopped: { exitCode: gaveUp, reason: gaveUpReason ?? null, restarts: false } }
            : {}),
          startsAtLogin,
          unit: { name: unit.name, path: unit.path, installed: isInstalled, ...state },
          flood: { deadlines: flood.deadlines, sendBlock: flood.sendBlock ?? null },
        },
        [
          held
            ? held.connected
              ? `Serving profile ${unit.profile} since ${clock(held.startedAt)} (PID ${held.pid}), connected${held.connectedAt ? ` since ${clock(held.connectedAt)}` : ""}, ${how(by ?? "hand", unit)}.`
              : held.waiting
                ? `Waiting for the keyring for profile ${unit.profile} since ${clock(held.waiting.since)} (PID ${held.pid}, ${held.waiting.reason}) — unlock it (log in to the desktop session) and serve connects by itself, ${how(by ?? "hand", unit)}.`
                : `Starting profile ${unit.profile} since ${clock(held.startedAt)} (PID ${held.pid}) — not connected yet, ${how(by ?? "hand", unit)}.`
            : `Not serving profile ${unit.profile}.${currentAt ? ` The store was current at ${clock(currentAt)}.` : ""}${isInstalled && gaveUp === undefined && state.detail?.startsWith("failed") ? ` The unit failed — \`${app.command} ${unit.profile} server logs\`.` : ""}`,
          ...(gaveUp === exitCodeFor("authentication_error")
            ? [
                `It stopped because the login is no longer valid, and it will not restart by itself — \`${app.command} ${unit.profile} session start\`, then \`${app.command} ${unit.profile} server start\`.`,
              ]
            : gaveUp !== undefined
              ? [
                  `It stopped with ${gaveUpReason ?? `exit code ${gaveUp}`}, which a restart would not fix, so it will not restart by itself — \`${app.command} ${unit.profile} server logs\`, then \`${app.command} ${unit.profile} server start\`.`,
                ]
              : []),
          ...(left
            ? [
                `A serve that started ${clock(left.startedAt)} (PID ${left.pid}) is gone and left its lock — the next start takes it over.`,
              ]
            : []),
          unitLine,
          ...(flood.sendBlock ? [`Writes are held ${holdEnd(flood.sendBlock, clock)}: ${flood.sendBlock.hint}.`] : []),
          ...flood.deadlines.map(
            (one) =>
              `Asked to wait before ${one.operation}${one.chatId ? ` in chat ${one.chatId}` : ""} until ${clock(one.until)}.`,
          ),
        ],
        outdated ? [nextStep("server.restart", { args: {} })] : [],
      )
    })

  annotate(command.command("logs"), {
    effects: LOCAL_READ,
    examples: [`${app.command} personal server logs --limit 20`],
  })
    .description("serve's latest log lines — from the journal under systemd, else its log file")
    .option("-n, --limit <n>", "how many lines", (value) => wholeNumber(value), 50)
    .action(async function (this: Command) {
      const { limit: lines } = this.opts<{ limit: number }>()
      const { context, platform, unit } = prepare(this)
      const text = existsSync(unit.path) ? await platform.logs(unit, lines) : tail(unit.logPath, lines)
      if (!text) context.renderer.note(`no log yet for profile ${unit.profile}`)
      renderAnswer(this, context, wholeList("server logs", text.split("\n").filter(Boolean)), () =>
        text ? readableLog(text.replace(/\n$/, "")) : "",
      )
    })

  grantsAuthority(
    annotate(command.command("install"), {
      effects: LOCAL_WRITE,
      examples: [`${app.command} personal server install`],
    }),
  )
    .summary("install this profile's background server to start at every login")
    .description(
      "write a systemd user unit or a launchd agent for this profile and have it start at every login; starts nothing now",
    )
    .action(async function (this: Command) {
      const { context, platform, unit, each, say } = prepare(this)
      const replaced = existsSync(unit.path)
      writeSecurely(unit.path, platform.text(unit, app), 0o644)
      platform.prepare?.(unit)
      // A unit of moved folders runs a development checkout, which must not start at every login on the owner's keyring.
      const moved = Object.keys(locationVariables(app, context.env)).length > 0
      if (!moved) await each(platform.install(unit))
      say(
        {
          profile: unit.profile,
          unit: unit.name,
          path: unit.path,
          command: unit.command,
          replaced,
          startsAtLogin: !moved,
        },
        [
          `${replaced ? "Rewrote" : "Wrote"} ${tilde(unit.path, context.env)} — ${
            moved ? "with moved folders it does not start at login" : "it starts at every login"
          }, nothing started now.`,
          `It runs: ${unit.command.map((word) => tilde(word, context.env)).join(" ")}`,
          `Start it now: ${app.command} ${unit.profile} server start · never at login: ${app.command} ${unit.profile} server uninstall`,
          // Suggested, never turned on: an agent reading chats every morning is the owner's choice (NEED-161).
          `A daily follow-up review is off. To turn it on: ${app.command} ${unit.profile} schedule agent follow-ups claude "${followUpsPrompt(app.command)}" --at 08:30`,
        ],
      )
    })

  grantsAuthority(
    annotate(command.command("uninstall"), {
      effects: LOCAL_WRITE,
      examples: [`${app.command} personal server uninstall`],
    }),
  )
    .description("remove this profile's unit, so it no longer starts at login; stop it first")
    .action(async function (this: Command) {
      const { context, platform, unit, each, say } = prepare(this)
      installed(unit)
      const state = await platform.state(unit)
      if (state.active || state.pending) {
        throw new CliError(
          "validation_error",
          `the unit is ${state.active ? "running" : (state.detail ?? "about to start again")} — \`${app.command} ${unit.profile} server stop\` first`,
        )
      }
      await each(platform.uninstall(unit))
      rmSync(unit.path, { force: true })
      say({ profile: unit.profile, unit: unit.name, path: unit.path, removed: true }, [
        `Removed ${tilde(unit.path, context.env)}.`,
      ])
    })

  return command
})

const wholeNumber = (value: string): number => {
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 1) throw new CliError("validation_error", `"${value}" is not a count`)
  return parsed
}
