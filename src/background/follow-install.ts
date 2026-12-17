import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import { resolvePaths } from "@wirecat/cli-base"
import type { AppIdentity } from "../ports/app.js"
import { listSchedules, scheduleFile, schedulesDir } from "./schedules.js"
import { globalRoots, isGlobalInstall, type ServerSystem, thisMachine } from "./system.js"
import { type Timer, timerFor } from "./timers.js"
import { locationNames, locationVariables, systemdQuote, unitSearchPath } from "./units.js"

export interface Repointed {
  /** A schedule's name, or a serve unit's file name. */
  name: string
  kind?: "serve"
  /** The program words the timer started: gone, or kept when only PATH was added. */
  from: string[]
  to: string[]
  /** Only PATH was added: the program exists, but it is a link that finds Node on PATH and the timer set none. */
  pathOnly?: true
}

const real = (path: string) => {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/**
 * Points each schedule's timer whose program is gone at the install running now. A timer names Node and the CLI's
 * script by absolute path; a move to another installer (nvm's npm to pnpm, say) deletes that script, and the timer
 * then fails before any of the CLI's code runs, so it cannot record the failure or mend itself.
 *
 * Any command runs this, so it changes only the program words and PATH: the file and the seal the timer passes stay, so
 * a schedule file edited since it was saved still does not run. It touches only a timer that exists and is broken, and
 * only from a global install: a checkout or `npx` would point it at a folder that goes away. A timer written before
 * timers carried PATH, starting an installer's link, is broken too: the link finds Node on PATH, which the timer lacks.
 */
export const followInstall = async (
  app: AppIdentity,
  system: ServerSystem,
  env: NodeJS.ProcessEnv,
  timer: Timer = timerFor(app, system, env),
): Promise<Repointed[]> => {
  const { installed, repoint } = timer
  if (!installed || !repoint) return []
  if (!fromGlobalInstall(system, env)) return []
  const state = resolvePaths({ appName: app.appName, prefix: app.envPrefix, env }).state
  const done: Repointed[] = []
  for (const schedule of listSchedules(state)) {
    if (schedule.paused) continue
    const timer = installed(schedule.name)
    const argv = timer?.argv
    const at = argv?.indexOf("exec") ?? -1
    if (!argv || at < 1 || argv[at - 1] !== "schedule" || argv[at + 1] !== scheduleFile(state, schedule.name)) continue
    const from = argv.slice(0, at - 1)
    if (from.length === 0) continue
    const gone = !from.every((word) => existsSync(word))
    if (!gone && (from.length > 1 || timer?.path || !schedule.environment.PATH)) continue
    const to = gone ? system.entry : from
    await repoint(schedule, [...to, ...argv.slice(at - 1)])
    done.push({ name: schedule.name, from, to, ...(gone ? {} : { pathOnly: true as const }) })
  }
  return done
}

/**
 * An installer's program link outside any `node_modules` proves a global install by itself: WireCat Desktop's pnpm keeps
 * its tools in a home of its own, which `globalRoots` does not know without `PNPM_HOME`.
 */
const fromGlobalInstall = (system: ServerSystem, env: NodeJS.ProcessEnv): boolean => {
  if (system.running && system.entry.length === 1) return true
  const [node = "", script = ""] = system.entry
  const running = system.running ?? { node, script }
  return isGlobalInstall(real(running.script), globalRoots(env, real(running.node)))
}

const unitFolder = (env: NodeJS.ProcessEnv): string | undefined =>
  env.XDG_CONFIG_HOME
    ? join(env.XDG_CONFIG_HOME, "systemd", "user")
    : env.HOME && join(env.HOME, ".config", "systemd", "user")

/** This CLI's serve units, by the prefix `server install` names them with. */
export const serveUnitFiles = (app: AppIdentity, env: NodeJS.ProcessEnv): string[] => {
  const folder = unitFolder(env)
  if (!folder) return []
  try {
    return readdirSync(folder)
      .filter((name) => name.startsWith(`${app.command}-serve-`) && name.endsWith(".service"))
      .map((name) => join(folder, name))
  } catch {
    return []
  }
}

const execWords = (line: string): string[] =>
  [...line.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map(([, word = ""]) =>
    word.replace(/\\(.)/g, "$1").replaceAll("%%", "%").replaceAll("$$", "$"),
  )

/** The unit's location variables, which say whose folders it runs on: the owner's, or a checkout's. */
const unitLocations = (app: AppIdentity, text: string): Record<string, string> => {
  const names = new Set(locationNames(app))
  return Object.fromEntries(
    [...text.matchAll(/^Environment=(.*)$/gm)]
      .flatMap(([, line = ""]) => execWords(line))
      .map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)])
      .filter(([name]) => names.has(name ?? "")),
  )
}

const sameLocations = (one: Record<string, string>, other: Record<string, string>) =>
  JSON.stringify(Object.entries(one).sort()) === JSON.stringify(Object.entries(other).sort())

/**
 * Points each serve unit whose program is gone at the install running now, as `followInstall` does for schedules.
 * `serve` restarts on failure, so a unit naming a removed install fails every 30 seconds and archives nothing until a
 * command mends it. Only a unit on this run's folders moves: a checkout's unit names other ones. A unit written before
 * units carried PATH gets the PATH of this run: the link a unit now names finds Node there. Nothing is started here, but
 * a unit still restarting takes the new program at its next restart, within `RestartSec`.
 */
export const followServeUnits = async (
  app: AppIdentity,
  system: ServerSystem,
  env: NodeJS.ProcessEnv,
): Promise<Repointed[]> => {
  if (system.platform !== "linux" || !fromGlobalInstall(system, env)) return []
  const done: Repointed[] = []
  for (const file of serveUnitFiles(app, env)) {
    const text = readFileSync(file, "utf8")
    const line = /^ExecStart=(.*)$/m.exec(text)
    if (!line || !sameLocations(unitLocations(app, text), locationVariables(app, env))) continue
    const words = execWords(line[1] ?? "")
    const first = words.findIndex((word) => !word.startsWith("/"))
    const from = words.slice(0, first === -1 ? words.length : first)
    if (from.length === 0 || from.every((word) => existsSync(word))) continue
    const program = `ExecStart=${[...system.entry, ...words.slice(from.length)]
      .map((word) => systemdQuote(word, { command: true }))
      .join(" ")}`
    const path = unitSearchPath(env).PATH
    const withPath =
      /^Environment="PATH=/m.test(text) || !path ? program : `${program}\nEnvironment=${systemdQuote(`PATH=${path}`)}`
    writeFileSync(
      file,
      text.replace(line[0], () => withPath),
    )
    done.push({ name: basename(file), kind: "serve", from, to: system.entry })
  }
  if (done.length) await system.run(["systemctl", "--user", "daemon-reload"], env)
  return done
}

/** What `followInstall` did, as one stderr line per schedule, or nothing; it never fails the command it runs before. */
export const followInstallNotice = async (
  app: AppIdentity,
  env: NodeJS.ProcessEnv,
  given: ServerSystem | undefined,
): Promise<string | undefined> => {
  try {
    const system = given ?? thisMachine(env.HOME)
    const schedules = existsSync(schedulesDir(resolvePaths({ appName: app.appName, prefix: app.envPrefix, env }).state))
    const moved = [
      ...(schedules ? await followInstall(app, system, env) : []),
      ...(await followServeUnits(app, system, env)),
    ]
    return moved.length
      ? moved
          .map(({ name, kind, from, to, pathOnly }) =>
            pathOnly
              ? `${app.command}: schedule ${name} starts ${from.join(" ")}, which finds Node on PATH; its timer now sets PATH`
              : `${app.command}: ${kind === "serve" ? "serve unit" : "schedule"} ${name} started ${from.join(" ")}, which is gone; it now starts ${to.join(" ")}`,
          )
          .join("\n")
      : undefined
  } catch {
    return undefined
  }
}
