import { CliError } from "@wirecat/cli-base"
import { metaOf } from "@wirecat/cli-base/commands"
import type { Command } from "commander"
import { type Lock, lockPath, readLock } from "../background/lock.js"
import { alive } from "../background/processes.js"
import { RELAY_PROTOCOL } from "../background/relay.js"
import type { AppIdentity } from "../ports/app.js"
import { commandPathOf } from "./command-contract.js"
import { isLogin, isOtherServiceCall, leavesBySetting } from "./effects.js"
import { absoluteFrom, isLocalPathArgument, isLocalPathOption } from "./path-options.js"

/** Not through serve: serve itself, its unit, and what has no messenger profile. */
const LOCAL_ROOTS = new Set(["serve", "server", "bot"])

export interface RelayTarget {
  lock: Lock & { relay: NonNullable<Lock["relay"]> }
  profile: string
}

/**
 * The serve that runs this command for us, when one holds the profile's connection and offers its relay. Only a
 * command that reaches the messenger goes; one that reads or writes this machine alone runs here, as does a login
 * or a logout.
 */
export const relayTarget = (
  app: AppIdentity,
  action: Command,
  flags: { offline?: boolean; http?: boolean },
  settingsOf: () => { profile: string | undefined; configured?: Readonly<Record<string, unknown>> },
  env: NodeJS.ProcessEnv,
): RelayTarget | undefined => {
  const { effects, lifetime } = metaOf(action)
  if (
    effects === undefined ||
    effects.remote === "none" ||
    lifetime === "interactive" ||
    isLogin(action) ||
    (isOtherServiceCall(action) && !leavesBySetting(action))
  )
    return undefined
  const path = commandPathOf(action)
  if (LOCAL_ROOTS.has(path[0] ?? "") || flags.offline === true) return undefined
  if (path[0] === "mcp" && flags.http === true) return undefined
  let settings: ReturnType<typeof settingsOf>
  try {
    settings = settingsOf()
  } catch {
    return undefined
  }
  const { profile, configured } = settings
  if (profile === undefined || isOtherServiceCall(action, configured && { env, configured })) return undefined
  const lock = readLock(lockPath(app, profile, env))
  if (lock?.relay === undefined || !alive(lock.pid)) return undefined
  if (lock.relay.protocol !== RELAY_PROTOCOL) {
    throw new CliError(
      "provider_unavailable",
      `${app.command} ${profile} serve (PID ${lock.pid}) runs another version of the relay — restart it: ` +
        `\`${app.command} ${profile} server restart\``,
      { retryable: false, sent: false },
    )
  }
  return { lock: lock as RelayTarget["lock"], profile }
}

/** The live serve of `profile` that offers its relay, if one runs. */
export const servingLock = (app: AppIdentity, profile: string, env: NodeJS.ProcessEnv): Lock | undefined => {
  const lock = readLock(lockPath(app, profile, env))
  return lock?.relay !== undefined && alive(lock.pid) ? lock : undefined
}

/**
 * A command serve runs for a client reads the client's files: a value whose placeholder names a path is made
 * absolute against the client's working directory before the action sees it.
 */
export const absolutePaths = (action: Command, cwd: string): void => {
  for (let at: Command | null = action; at; at = at.parent) {
    for (const option of at.options) {
      if (!isLocalPathOption(at, option)) continue
      const key = option.attributeName()
      const value = at.getOptionValue(key)
      if (value !== undefined) at.setOptionValueWithSource(key, absoluteFrom(cwd, value), at.getOptionValueSource(key))
    }
  }
  action.registeredArguments.forEach((argument, index) => {
    if (isLocalPathArgument(action, argument))
      action.processedArgs[index] = absoluteFrom(cwd, action.processedArgs[index])
  })
}
