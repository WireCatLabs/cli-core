import { CliError } from "@wirecat/cli-base"
import { type AppIdentity, envName, readOnlyLockOf, readOnlyRefusal } from "../ports/app.js"
import { agentOf, viaOf } from "../runs/run-context.js"
import { storePath } from "../store/path.js"
import { sharedConfigPath } from "../store/shared-config.js"
import { switchWrites, writesSwitches } from "./setup-answers.js"

/** This tool's write switch; `writes.all` is every WireCat tool's, the first-run answer. */
export const WRITES = "writes"
export const WRITES_ALL = "writes.all"
export const WRITES_SETTINGS = [WRITES, WRITES_ALL]

export const isWritesSetting = (setting: string): boolean => setting === WRITES || setting === WRITES_ALL

const ON = ["on", "true", "yes"]
const OFF = ["off", "false", "no"]

const onOf = (value: string | undefined): boolean => {
  if (value === undefined) return true
  const word = value.trim().toLowerCase()
  if (ON.includes(word)) return true
  if (OFF.includes(word)) return false
  throw new CliError("validation_error", `writes takes on or off, not ${value}`, { param: "value" })
}

/**
 * Turns WireCat writes on or off, for this tool or for every one. Off is always allowed; on lifts a limit, so only the
 * owner turns it on: at a terminal or from WireCat Desktop, never from an agent's run. That is a guard against a change
 * by mistake, not a boundary: a process that can edit the shared config file can write the switch itself.
 */
export const changeWrites = (
  app: AppIdentity,
  env: NodeJS.ProcessEnv,
  setting: string,
  value: string | undefined,
  { agent, terminal }: { agent: boolean; terminal: boolean },
) => {
  const on = onOf(value)
  const lock = readOnlyLockOf(app, env)
  if (lock) throw readOnlyRefusal(lock, "change the write switches")
  const profileLock = envName(app, "PROFILE_LOCK")
  if (on && env[profileLock])
    throw new CliError(
      "permission_error",
      `this process is locked to one profile (${profileLock}) — turning ${setting} on lifts every profile's limit`,
    )
  if (on && (agent || agentOf(env) || !(terminal || viaOf(env) === "desktop")))
    throw new CliError(
      "permission_error",
      `only the owner turns WireCat writes on: at a terminal (\`${app.command} config set ${setting} on\`) or with ` +
        "the switch in WireCat Desktop; an agent's run, or a script without a terminal, cannot",
      { reason: "permission.owner-only" },
    )
  const path = sharedConfigPath(storePath(env), env)
  switchWrites(path, on, setting === WRITES_ALL ? undefined : app.command)
  return {
    result: { file: path, scope: "shared", setting, value: on ? "on" : "off" },
    note:
      setting === WRITES_ALL
        ? `every WireCat tool on this computer — ${on ? "each profile's permissions decide its writes again" : "no tool writes, for you, scripts and agents alike"}`
        : `${app.command} on this computer — ${on ? "each profile's permissions decide its writes again" : `${app.command} writes nothing, for you, scripts and agents alike`}`,
  }
}

/** The two switches as `config show` lists them, beside the store settings. */
export const writesRows = (app: Pick<AppIdentity, "command">, env: NodeJS.ProcessEnv) => {
  const path = sharedConfigPath(storePath(env), env)
  const { all, tool } = writesSwitches(path, app.command)
  return [
    { setting: WRITES, value: tool ? "on" : "off", from: tool ? "default" : path, scope: "shared" },
    { setting: WRITES_ALL, value: all ? "on" : "off", from: all ? "default" : path, scope: "shared" },
  ]
}

/** What `doctor` and `session status` say about WireCat's own write switches. */
export const writesState = (app: Pick<AppIdentity, "command">, env: NodeJS.ProcessEnv) => {
  const { all, tool } = writesSwitches(sharedConfigPath(storePath(env), env), app.command)
  return {
    on: all && tool,
    all: all ? ("on" as const) : ("off" as const),
    tool: tool ? ("on" as const) : ("off" as const),
    ...(all && tool ? {} : { fix: `${app.command} config set ${all ? WRITES : WRITES_ALL} on` }),
  }
}
