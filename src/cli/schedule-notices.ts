import { resolvePaths } from "@wirecat/cli-base"
import { followInstallNotice } from "../background/follow-install.js"
import { failingNotice, scheduledRuns } from "../background/schedules.js"
import type { ServerSystem } from "../background/system.js"
import type { AppIdentity } from "../ports/app.js"

const failingNoticeFor = (app: AppIdentity, env: NodeJS.ProcessEnv, statusCommand: string) => {
  try {
    const state = resolvePaths({ appName: app.appName, prefix: app.envPrefix, env }).state
    return failingNotice(app.command, scheduledRuns(state), statusCommand)
  } catch {
    return undefined
  }
}

/**
 * What a command outside a scheduled run tells about the schedules on stderr: the timers it pointed at this install,
 * and the schedules failing. `schedule exec` repoints nothing: the timer that started it started a program that exists.
 */
export const scheduleNotices = async (
  app: AppIdentity,
  env: NodeJS.ProcessEnv,
  path: string[],
  statusCommand: string,
  system: ServerSystem | undefined,
): Promise<string | undefined> => {
  const moved = path.join(" ") === "schedule exec" ? undefined : await followInstallNotice(app, env, system)
  const failing = path[0] === "schedule" ? undefined : failingNoticeFor(app, env, statusCommand)
  return [moved, failing].filter(Boolean).join("\n") || undefined
}
