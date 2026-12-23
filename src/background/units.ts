import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync } from "node:fs"
import { delimiter, dirname, isAbsolute, join } from "node:path"
import { CliError, CREDENTIAL_STORAGE_ENV, credentialStorageOf } from "@wirecat/cli-base"
import type { AppIdentity } from "../ports/app.js"
import { type ServerSystem, stableSearchPath } from "./system.js"

export interface Unit {
  profile: string
  /** What `systemctl` or `launchctl` call it. */
  name: string
  path: string
  logPath?: string
  /** What the unit runs, and the variables it runs with. */
  command: string[]
  environment: Record<string, string>
  /** What the server does, for `systemctl status` and the agent list. */
  purpose?: string
  /**
   * Exit codes that must not start it again — a refused login retried every 30 s is a login per
   * retry. launchd cannot leave out single codes, so with any of these its agent does not restart.
   */
  noRestartOn?: number[]
}

/**
 * Only the variables that say **where** the files are travel into the unit: a unit written from a
 * development checkout must open that checkout's session and store, never the owner's real ones.
 * Nothing that could hold a credential is copied.
 */
/** The variables that move a CLI's files elsewhere. */
export const locationNames = (app: AppIdentity): string[] => [
  ...["CONFIG_DIR", "STATE_DIR", "CACHE_DIR"].map((name) => `${app.envPrefix}_${name}`),
  "MESSAGING_STORE",
  "MESSAGING_STATE_DIR",
  "WIRECAT_STATE_DIR",
]

export const locationVariables = (app: AppIdentity, env: NodeJS.ProcessEnv): Record<string, string> =>
  Object.fromEntries(locationNames(app).flatMap((name) => (env[name] === undefined ? [] : [[name, env[name]]])))

/**
 * PATH for a unit: systemd starts one with almost no PATH, and the program a unit names may be an installer's link that
 * finds Node there. A relative folder (pnpm's ./node_modules/.bin) means another folder from the unit's, so it is left
 * out.
 */
export const unitSearchPath = (env: NodeJS.ProcessEnv): Record<string, string> => {
  const path = stableSearchPath(
    (env.PATH ?? "")
      .split(delimiter)
      .filter((folder) => folder !== "" && isAbsolute(folder))
      .join(delimiter),
    env.HOME,
  )
  return path ? { PATH: path } : {}
}

/**
 * `--credential-storage` reaches a command as `WIRECAT_CREDENTIAL_STORAGE`. A unit lacks what a shell profile sets, so
 * without it a keyring-only computer's background run would fall back to the file. Not in `locationVariables`: unit
 * names are made from those.
 */
export const unitCredentialStorage = (env: NodeJS.ProcessEnv): Record<string, string> => {
  const storage = env[CREDENTIAL_STORAGE_ENV]?.trim()
  return storage ? { [CREDENTIAL_STORAGE_ENV]: credentialStorageOf(storage, CREDENTIAL_STORAGE_ENV) } : {}
}

/**
 * A unit written with location variables runs another installation — a development checkout — so
 * its name says which: under the bare name, `server start` there drove the owner's real unit.
 */
export const unitScope = (app: AppIdentity, profile: string, env: NodeJS.ProcessEnv, separator = "-") => {
  const where = Object.entries(locationVariables(app, env)).sort(([a], [b]) => a.localeCompare(b))
  if (where.length === 0) return profile
  return `${profile}${separator}${createHash("sha256").update(JSON.stringify(where)).digest("hex").slice(0, 8)}`
}

export interface Platform {
  unit: (base: Omit<Unit, "name" | "path">) => Unit
  text: (unit: Unit, app: AppIdentity) => string
  start: (unit: Unit) => string[][]
  stop: (unit: Unit) => string[][]
  state: (unit: Unit) => Promise<UnitState>
  logs: (unit: Unit, lines: number) => Promise<string>
  /** What must exist before the unit first runs. */
  prepare?: (unit: Unit) => void
  /** Run before `start`, each allowed to fail: a unit that is not loaded has nothing to clear. */
  clear?: (unit: Unit) => string[][]
  /** Run once the file is written: the unit starts with every login from then on, and nothing starts now. */
  install: (unit: Unit) => string[][]
  /** Run before the file is removed: it no longer starts at login. */
  uninstall: (unit: Unit) => string[][]
}

export interface UnitState {
  loaded: boolean
  active: boolean
  /** Not running this moment and not at rest: systemd waits to start it again, or is still stopping it. */
  pending?: boolean
  /** It starts with the owner's session: at login, or at boot when systemd keeps the user's services (linger). */
  enabled?: boolean
  pid?: number
  detail?: string
  exitCode?: number
}

const home = (env: NodeJS.ProcessEnv): string => {
  if (!env.HOME) throw new CliError("configuration_error", "HOME is not set, so there is nowhere to put the unit")
  return env.HOME
}

/** `%` is a specifier in both; `$` is a variable only in `ExecStart=` — in `Environment=` it is itself. */
export const systemdQuote = (value: string, { command = false } = {}) => {
  const quoted = value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%")
  return `"${command ? quoted.replaceAll("$", "$$$$") : quoted}"`
}

/** The template unit that tells the owner a unit failed; only the owner's own setup installs it. */
export const ALERT_UNIT = "wirecat-alert@.service"

/** A unit naming a missing OnFailure= template logs an error on every failure, so only an installed one is named. */
export const alertOnFailure = (folder: string): string[] =>
  existsSync(join(folder, ALERT_UNIT)) ? ["OnFailure=wirecat-alert@%n.service"] : []

export const systemd = (app: AppIdentity, system: ServerSystem, env: NodeJS.ProcessEnv): Platform => {
  const folder = join(env.XDG_CONFIG_HOME ?? join(home(env), ".config"), "systemd", "user")
  const checked = async (argv: string[]) => {
    const ran = await system.run(argv, env)
    if (ran.code !== 0) throw new CliError("configuration_error", `${argv.join(" ")} failed: ${ran.stderr.trim()}`)
    return ran.stdout
  }
  return {
    unit: (base) => {
      const name = `${app.command}-serve-${unitScope(app, base.profile, base.environment)}.service`
      return { ...base, name, path: join(folder, name) }
    },
    text: (unit) =>
      [
        "[Unit]",
        `Description=${app.command} serve — ${unit.purpose ?? "keep the local message archive current"} (profile ${unit.profile})`,
        ...alertOnFailure(folder),
        // systemd's default (5 starts in 10 s) never trips with RestartSec=30, so a serve that crashed at once
        // restarted forever in silence. A crash cycle over 90 s still never trips this one.
        "StartLimitIntervalSec=1800",
        "StartLimitBurst=20",
        "",
        "[Service]",
        `ExecStart=${unit.command.map((word) => systemdQuote(word, { command: true })).join(" ")}`,
        ...Object.entries(unit.environment).map(([name, value]) => `Environment=${systemdQuote(`${name}=${value}`)}`),
        "Restart=on-failure",
        // A restart skips the failed state, so OnFailure= fires only when serve stops for good (a code in
        // RestartPreventExitStatus, or the start limit), not on each crash it restarts from.
        "RestartMode=direct",
        "RestartSec=30",
        ...(unit.noRestartOn?.length ? [`RestartPreventExitStatus=${unit.noRestartOn.join(" ")}`] : []),
        "",
        "[Install]",
        // Not graphical-session.target: a desktop without systemd's session targets, or a machine reached only
        // over ssh, would never start it. serve stays up through a keyring still locked at boot and connects once
        // it opens: restarting on it tripped the start limit within 10 minutes.
        "WantedBy=default.target",
        "",
      ].join("\n"),
    install: (unit) => [
      ["systemctl", "--user", "daemon-reload"],
      ["systemctl", "--user", "enable", unit.name],
    ],
    uninstall: (unit) => [["systemctl", "--user", "disable", unit.name]],
    // A unit stopped by its start limit refuses a start by hand until the 30 minutes pass.
    clear: (unit) => [["systemctl", "--user", "reset-failed", unit.name]],
    start: (unit) => [
      ["systemctl", "--user", "daemon-reload"],
      ["systemctl", "--user", "start", unit.name],
    ],
    stop: (unit) => [["systemctl", "--user", "stop", unit.name]],
    state: async (unit) => {
      const ran = await system.run(
        [
          "systemctl",
          "--user",
          "show",
          unit.name,
          "-p",
          "LoadState",
          "-p",
          "ActiveState",
          "-p",
          "SubState",
          "-p",
          "MainPID",
          "-p",
          "ExecMainCode",
          "-p",
          "ExecMainStatus",
          "-p",
          "UnitFileState",
        ],
        env,
      )
      const fields = Object.fromEntries(
        ran.stdout
          .split("\n")
          .filter((line) => line.includes("="))
          .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
      )
      const pid = Number(fields.MainPID)
      // ExecMainStatus is the signal's number when the process was killed; 1 (CLD_EXITED) means it exited.
      const exitCode = fields.ExecMainCode === "1" ? Number(fields.ExecMainStatus) : 0
      return {
        loaded: fields.LoadState === "loaded",
        active: fields.ActiveState === "active",
        ...(fields.ActiveState === "activating" || fields.ActiveState === "deactivating" ? { pending: true } : {}),
        ...(fields.UnitFileState ? { enabled: fields.UnitFileState === "enabled" } : {}),
        ...(pid > 0 ? { pid } : {}),
        ...(exitCode > 0 ? { exitCode } : {}),
        ...(fields.ActiveState ? { detail: `${fields.ActiveState} (${fields.SubState})` } : {}),
      }
    },
    logs: (unit, lines) => checked(["journalctl", "--user", "-u", unit.name, "-n", String(lines), "--no-pager"]),
  }
}

const xml = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")

export const launchd = (app: AppIdentity, system: ServerSystem, env: NodeJS.ProcessEnv): Platform => {
  const folder = join(home(env), "Library", "LaunchAgents")
  const domain = `gui/${system.uid}`
  return {
    unit: (base) => {
      const name = `${app.appName}.serve.${unitScope(app, base.profile, base.environment, ".")}`
      return { ...base, name, path: join(folder, `${name}.plist`) }
    },
    text: (unit) =>
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
        '<plist version="1.0">',
        "<dict>",
        `  <key>Label</key><string>${xml(unit.name)}</string>`,
        "  <key>ProgramArguments</key>",
        "  <array>",
        ...unit.command.map((word) => `    <string>${xml(word)}</string>`),
        "  </array>",
        "  <key>EnvironmentVariables</key>",
        "  <dict>",
        ...Object.entries(unit.environment).map(
          ([name, value]) => `    <key>${xml(name)}</key><string>${xml(value)}</string>`,
        ),
        "  </dict>",
        // biome-ignore lint/security/noSecrets: launchd plist template, not a key
        "  <key>RunAtLoad</key><true/>",
        ...(unit.noRestartOn?.length ? [] : ["  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>"]),
        "  <key>ThrottleInterval</key><integer>30</integer>",
        `  <key>StandardOutPath</key><string>${xml(unit.logPath ?? "")}</string>`,
        `  <key>StandardErrorPath</key><string>${xml(unit.logPath ?? "")}</string>`,
        "</dict>",
        "</plist>",
        "",
      ].join("\n"),
    // launchd loads every agent in the folder at login, RunAtLoad starts it; `enable` clears a `disable` left by
    // an older stop or uninstall, which would outrank the file.
    install: (unit) => [["launchctl", "enable", `${domain}/${unit.name}`]],
    uninstall: (unit) => [["launchctl", "disable", `${domain}/${unit.name}`]],
    start: (unit) => [
      ["launchctl", "enable", `${domain}/${unit.name}`],
      ["launchctl", "bootstrap", domain, unit.path],
    ],
    stop: (unit) => [["launchctl", "bootout", `${domain}/${unit.name}`]],
    state: async (unit) => {
      const enabled = launchdEnabled((await system.run(["launchctl", "print-disabled", domain], env)).stdout, unit.name)
      const ran = await system.run(["launchctl", "print", `${domain}/${unit.name}`], env)
      if (ran.code !== 0) return { loaded: false, active: false, enabled }
      const state = /^\s*state = (.+)$/m.exec(ran.stdout)?.[1]?.trim()
      const pid = Number(/^\s*pid = (\d+)$/m.exec(ran.stdout)?.[1])
      const exitCode = Number(/^\s*last exit code = (\d+)/m.exec(ran.stdout)?.[1])
      return {
        loaded: true,
        active: state === "running",
        enabled,
        ...(pid > 0 ? { pid } : {}),
        ...(exitCode > 0 ? { exitCode } : {}),
        ...(state ? { detail: state } : {}),
      }
    },
    // launchd opens the log itself and does not create its folder.
    prepare: (unit) => {
      if (unit.logPath) mkdirSync(dirname(unit.logPath), { recursive: true, mode: 0o700 })
    },
    logs: async (unit, lines) => tail(unit.logPath, lines),
  }
}

/** `launchctl print-disabled` lists overrides as `"label" => disabled` (older macOS: `=> true`); none is enabled. */
export const launchdEnabled = (listing: string, label: string): boolean => {
  const quoted = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const value = new RegExp(`"${quoted}"\\s*=>\\s*(\\w+)`).exec(listing)?.[1]
  return value !== "disabled" && value !== "true"
}

/**
 * serve's log lines for a person: a log record as `time severity body`, anything else — a line from an
 * older serve, the summary it prints on stop — as it is. A journal's own prefix is kept.
 */
export const readableLog = (text: string): string =>
  text
    .split("\n")
    .map((line) => {
      const start = line.indexOf("{")
      if (start < 0) return line
      try {
        const record = JSON.parse(line.slice(start)) as { time?: unknown; severity?: unknown; body?: unknown }
        if (typeof record.time !== "string" || typeof record.severity !== "string" || typeof record.body !== "string")
          return line
        return `${line.slice(0, start)}${record.time} ${record.severity.padEnd(5)} ${record.body}`
      } catch {
        return line
      }
    })
    .join("\n")

export const tail = (path: string | undefined, lines: number): string =>
  path && existsSync(path) ? `${readFileSync(path, "utf8").split("\n").filter(Boolean).slice(-lines).join("\n")}\n` : ""

/** Where there is neither: `start` still runs serve in the background; only `install` needs one of them. */
export const noUnits = (app: AppIdentity, system: ServerSystem): Platform => {
  const refuse = (unit: Unit): never => {
    throw new CliError(
      "validation_error",
      `${app.command} server install knows systemd (Linux) and launchd (macOS), not ${system.platform} — \`${app.command} ${unit.profile} server start\` runs serve without a unit`,
    )
  }
  return {
    unit: (base) => ({ ...base, name: `${app.command}-serve-${base.profile}`, path: "" }),
    text: refuse,
    start: refuse,
    stop: refuse,
    install: refuse,
    uninstall: refuse,
    state: async () => ({ loaded: false, active: false }),
    logs: async () => "",
  }
}

export const platformFor = (app: AppIdentity, system: ServerSystem, env: NodeJS.ProcessEnv): Platform => {
  if (system.platform === "linux") return systemd(app, system, env)
  if (system.platform === "darwin") return launchd(app, system, env)
  return noUnits(app, system)
}
