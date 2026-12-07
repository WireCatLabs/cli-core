import { existsSync, realpathSync } from "node:fs"
import { resolvePaths } from "@wirecat/cli-base"
import type { AppIdentity } from "../ports/app.js"
import { listSchedules, scheduleFile, schedulesDir } from "./schedules.js"
import { globalRoots, isGlobalInstall, type ServerSystem, thisMachine } from "./system.js"
import { type Timer, timerFor } from "./timers.js"

export interface Repointed {
  name: string
  /** The program words the timer started, which no longer exist. */
  from: string[]
  to: string[]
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
 * Any command runs this, so it changes only the program words: the file and the seal the timer passes stay, so a
 * schedule file edited since it was saved still does not run. It touches only a timer that exists and is broken, and
 * only from a global install: a checkout or `npx` would point it at a folder that goes away.
 */
export const followInstall = async (
  app: AppIdentity,
  system: ServerSystem,
  env: NodeJS.ProcessEnv,
  timer: Timer = timerFor(app, system, env),
): Promise<Repointed[]> => {
  const { installed, repoint } = timer
  if (!installed || !repoint) return []
  const [node = "", script = ""] = system.entry
  if (!isGlobalInstall(real(script), globalRoots(env, real(node)))) return []
  const state = resolvePaths({ appName: app.appName, prefix: app.envPrefix, env }).state
  const done: Repointed[] = []
  for (const schedule of listSchedules(state)) {
    if (schedule.paused) continue
    const argv = installed(schedule.name)
    const at = argv?.indexOf("exec") ?? -1
    if (!argv || at < 1 || argv[at - 1] !== "schedule" || argv[at + 1] !== scheduleFile(state, schedule.name)) continue
    const from = argv.slice(0, at - 1)
    if (from.length === 0 || from.every((word) => existsSync(word))) continue
    await repoint(schedule.name, [...system.entry, ...argv.slice(at - 1)])
    done.push({ name: schedule.name, from, to: system.entry })
  }
  return done
}

/** What `followInstall` did, as one stderr line per schedule, or nothing; it never fails the command it runs before. */
export const followInstallNotice = async (
  app: AppIdentity,
  env: NodeJS.ProcessEnv,
  given: ServerSystem | undefined,
): Promise<string | undefined> => {
  try {
    if (!existsSync(schedulesDir(resolvePaths({ appName: app.appName, prefix: app.envPrefix, env }).state)))
      return undefined
    const moved = await followInstall(app, given ?? thisMachine(env.HOME), env)
    return moved.length
      ? moved
          .map(
            ({ name, from, to }) =>
              `${app.command}: schedule ${name} started ${from.join(" ")}, which is gone; it now starts ${to.join(" ")}`,
          )
          .join("\n")
      : undefined
  } catch {
    return undefined
  }
}
