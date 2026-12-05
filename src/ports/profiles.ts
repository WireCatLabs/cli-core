import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { resolvePaths } from "@wirecat/cli-base"
import type { AppIdentity } from "./app.js"

/** Profiles somebody has logged in to, whether or not the configuration file names them. */
export const profilesWithAccounts = (app: AppIdentity, env: NodeJS.ProcessEnv): string[] => {
  const dir = join(resolvePaths({ appName: app.appName, prefix: app.envPrefix, env }).state, "accounts")
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => name.slice(0, -".json".length))
}

/** The profiles on this computer, as `session list` shows them: named in the configuration file, or logged in to. */
export const profilesHere = (app: AppIdentity, configured: readonly string[], env: NodeJS.ProcessEnv): string[] =>
  [...new Set([...configured, ...profilesWithAccounts(app, env)])].sort()
