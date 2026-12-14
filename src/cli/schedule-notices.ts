import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { resolvePaths } from "@wirecat/cli-base"
import { failingNotice, scheduledRuns, schedulesDir } from "../background/schedules.js"
import type { ServerSystem } from "../background/system.js"
import type { AppIdentity } from "../ports/app.js"

type StatusCommand = (profile: string | undefined) => string

// The schedule's own profile, not the one this command named: `tg bench …` pointed at personal's failing full-sync.
const failingNoticeFor = (app: AppIdentity, env: NodeJS.ProcessEnv, statusCommand: StatusCommand) => {
  try {
    const state = resolvePaths({ appName: app.appName, prefix: app.envPrefix, env }).state
    return failingNotice(app.command, scheduledRuns(state, app), statusCommand)
  } catch {
    return undefined
  }
}

const serveUnitsMayExist = (app: AppIdentity, env: NodeJS.ProcessEnv) => {
  const folder = env.XDG_CONFIG_HOME
    ? join(env.XDG_CONFIG_HOME, "systemd", "user")
    : env.HOME && join(env.HOME, ".config", "systemd", "user")
  try {
    return !!folder && readdirSync(folder).some((name) => name.startsWith(`${app.command}-serve-`))
  } catch {
    return false
  }
}

const followInstall = async (app: AppIdentity, env: NodeJS.ProcessEnv, system: ServerSystem | undefined) => {
  try {
    if (
      !existsSync(schedulesDir(resolvePaths({ appName: app.appName, prefix: app.envPrefix, env }).state)) &&
      !serveUnitsMayExist(app, env)
    )
      return undefined
  } catch {
    return undefined
  }
  // Loaded only where schedules or serve units exist: every command of every CLI pays for what loads before it.
  const { followInstallNotice } = await import("../background/follow-install.js")
  return followInstallNotice(app, env, system)
}

/**
 * What a command outside a scheduled run tells about the schedules on stderr: the timers it pointed at this install,
 * and the schedules failing. `schedule exec` repoints nothing: the timer that started it started a program that exists.
 */
export const scheduleNotices = async (
  app: AppIdentity,
  env: NodeJS.ProcessEnv,
  path: string[],
  statusCommand: StatusCommand,
  system: ServerSystem | undefined,
): Promise<string | undefined> => {
  const moved = path.join(" ") === "schedule exec" ? undefined : await followInstall(app, env, system)
  const failing = path[0] === "schedule" ? undefined : failingNoticeFor(app, env, statusCommand)
  return [moved, failing].filter(Boolean).join("\n") || undefined
}
