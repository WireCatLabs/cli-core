import { CliError } from "@wirecat/cli-base"
import { metaOf } from "@wirecat/cli-base/commands"
import type { Command } from "commander"
import { type AppIdentity, MESSENGER_CHANGE_REFUSAL, readOnlyLockOf, readOnlyRefusal } from "../ports/app.js"
import { ceilingRefusal, levelRefusal } from "../sends/guard.js"
import { SendJournal, sendsPathFor } from "../sends/journal.js"
import { CEILING_KEY, keyForCommand, levelFor, writeOfKey } from "../sends/permissions.js"
import { newOperationId } from "../sends/send-id.js"
import { alwaysAlsoChecked, availabilityRefusal, deniedRefusal, judgeCommand } from "./command-availability.js"
import { commandPathOf } from "./command-contract.js"
import { outputFor, withAgentLevels } from "./context.js"
import { changesMessenger, changesSource } from "./effects.js"
import { type CommandPermissions, refuseUnknownPermissionKeys } from "./permission-keys.js"
import type { ProgramDefinition } from "./program.js"
import { NONE_NAMED, type Settings, settingsFor } from "./settings.js"

/**
 * Refuses `--offline` for a command that needs the service: call it where the need depends on a flag, such as
 * `session status --check`. A command that always needs it is annotated `offline: false`, and `run()` refuses it.
 */
export const refuseOffline = (command: Command, service: string): void => {
  if (command.optsWithGlobals<{ offline?: boolean }>().offline)
    throw new CliError("permission_error", `this needs ${service}; leave out --offline`, { reason: "offline.refused" })
}

/**
 * Refuses `--offline` before anything runs when the command, or a group above it, is annotated `offline: false`. A
 * command's own `--dry-run` passes: it answers without the service.
 */
export const refuseOfflineCommand = (action: Command, app: AppIdentity, offline: boolean, preview: boolean) => {
  if (!offline || preview) return
  for (let command: Command | null = action; command; command = command.parent)
    if (metaOf(command).offline === false)
      throw new CliError(
        "permission_error",
        `\`${[app.command, ...commandPathOf(action)].join(" ")}\` needs the service, not the local copy; leave out --offline`,
        { reason: "offline.refused" },
      )
}

type Resolve = (flags: object, options: { env: NodeJS.ProcessEnv; needsProfile: false; readOnly: true }) => object

/**
 * Refuses a change on the messenger the read-only lock or the profile's level stops, before anything connects.
 * The send guard would refuse it too, but only after the command connected and found its chat. The journal
 * gets the shorter line this knows: the command's key and kind, and the chat only when the command was given its id.
 * A preview journals nothing, and the lock refuses it as well: it answers as the write would.
 */
export const refuseWriteBeforeConnecting = (
  action: Command,
  { app, env, dryRun, resolve }: { app: AppIdentity; env: NodeJS.ProcessEnv; dryRun: boolean; resolve?: Resolve },
): void => {
  if (!changesMessenger(action)) return
  const path = commandPathOf(action)
  const lock = readOnlyLockOf(app, env)
  // A bot keeps its own settings, journal and wording of the fix.
  if (path[0] === "bot") {
    if (lock) throw readOnlyRefusal(lock, MESSENGER_CHANGE_REFUSAL)
    return
  }
  if (!lock && dryRun) return
  const key = keyForCommand(path)
  if (!key) return
  const settings = (resolve ?? settingsFor(app).resolveSettings)(withAgentLevels(action, action.optsWithGlobals()), {
    env,
    needsProfile: false,
    readOnly: true,
  }) as Partial<Pick<Settings, "profile" | "permissions" | "permissionSources" | "sources">>
  const named = settings.profile !== undefined && settings.sources?.profile !== NONE_NAMED
  let refusal: CliError | undefined
  if (lock) refusal = readOnlyRefusal(lock, MESSENGER_CHANGE_REFUSAL)
  else if (named && settings.permissions) {
    const { level, key: from } = levelFor(settings.permissions, key)
    if (level === "deny" || level === "readonly")
      refusal = levelRefusal({
        profile: settings.profile as string,
        command: app.command,
        key,
        level,
        named: from,
        permissionSources: settings.permissionSources ?? {},
      })
  }
  if (!refusal) return
  if (named && !dryRun) {
    const chat = action.registeredArguments.findIndex((argument) => argument.name() === "chat")
    const given: unknown = chat < 0 ? undefined : action.processedArgs[chat]
    new SendJournal(sendsPathFor(app, settings.profile as string, env), {
      service: app.command,
      version: app.version,
    }).append({
      at: new Date().toISOString(),
      profile: settings.profile as string,
      chatId: typeof given === "string" && /^-?\d+$/.test(given) ? given : null,
      ...writeOfKey(key),
      key,
      operationId: newOperationId(),
      outcome: "refused",
      errorCode: refusal.code,
    })
  }
  throw refusal
}

/**
 * A command of a CLI that declares its own keys (`commandPermissions`), refused by its key before anything connects:
 * `deny` stops it, on its own key or on one it always also checks (`alsoChecks`, a read's `messages` say), `readonly` stops a change of the source but lets what only changes this computer run
 * (`changesSource`), whichever key set it, and
 * the read-only lock stops a write to the service; a command that declares no effects counts as both. `ask` is left to the write
 * guard, which can put the question. A saved or `--permission` key that names no command stops every keyed command;
 * housekeeping still runs, so `config unset` can remove it. Under the lock a non-messenger CLI still previews a
 * `--dry-run`, which sends nothing (WC-PERM-12); a messenger's preview stays refused.
 */
export const refuseByCommandPermissions = (
  action: Command,
  permissions: CommandPermissions,
  { app, env, dryRun, resolve }: { app: AppIdentity; env: NodeJS.ProcessEnv; dryRun: boolean; resolve: Resolve },
): void => {
  const key = permissions.keyOf(commandPathOf(action))
  if (!key) return
  const { effects } = metaOf(action)
  const lock = readOnlyLockOf(app, env)
  const preview = dryRun && app.messenger === false
  if (lock && (effects === undefined || effects.remote === "write") && !preview)
    throw readOnlyRefusal(lock, `run ${commandPathOf(action).join(" ")}`)
  const settings = resolve(withAgentLevels(action, action.optsWithGlobals<{ permission?: string[] }>()), {
    env,
    needsProfile: false,
    readOnly: true,
  }) as Pick<Settings, "profile" | "permissions" | "permissionSources" | "configPath"> &
    Partial<Pick<Settings, "savedPermissions" | "sources">>
  refuseUnknownPermissionKeys(action, settings, app.command, permissions, (line) =>
    outputFor(action).renderer.warn(line),
  )
  if (dryRun || settings.sources?.profile === NONE_NAMED) return
  const { level, key: named } = levelFor(settings.permissions, key, permissions.defaults)
  if (level === "deny") {
    if (named === CEILING_KEY) throw ceilingRefusal(key, app.command, settings.permissionSources[CEILING_KEY])
    throw deniedRefusal(
      { profile: settings.profile, command: app.command, permissionSources: settings.permissionSources },
      key,
      named,
    )
  }
  if (level === "readonly" && changesSource(action))
    throw levelRefusal({
      profile: settings.profile,
      command: app.command,
      key,
      level,
      named,
      permissionSources: settings.permissionSources,
    })
  // After the own key's levels, in `judgeCommand`'s order, so a terminal and an agent name the same key.
  const also = alwaysAlsoChecked(permissions, commandPathOf(action)).find(
    (one) => levelFor(settings.permissions, one, permissions.defaults).level === "deny",
  )
  if (also === undefined) return
  const { key: alsoNamed } = levelFor(settings.permissions, also, permissions.defaults)
  if (alsoNamed === CEILING_KEY) throw ceilingRefusal(also, app.command, settings.permissionSources[CEILING_KEY])
  throw deniedRefusal(
    { profile: settings.profile, command: app.command, permissionSources: settings.permissionSources },
    also,
    alsoNamed,
  )
}

/**
 * The profile's levels before the run of a messenger's command, as an MCP call judges them (`judgeCommand`): `deny` on
 * its key or on a key it reads (`readKeysForCommand`), and `readonly` on a change of the source, `store clear` say. A
 * terminal and an agent get the same answer, fix line included. `ask` is left to the command. A CLI that declares its
 * keys has `refuseByCommandPermissions`; a dry run and a run with no profile named are not judged.
 */
export const refuseByLevel = (
  action: Command,
  { app, configuration }: Pick<ProgramDefinition, "app" | "configuration">,
  env: NodeJS.ProcessEnv,
  dryRun: boolean,
): void => {
  const resolve = (configuration ?? settingsFor(app)).resolveSettings
  const keyOf = configuration?.permissionKey
  if (dryRun) return
  const path = commandPathOf(action)
  if (!(keyOf?.(path) ?? keyForCommand(path))) return
  let settings: Partial<Pick<Settings, "profile" | "permissions" | "permissionSources" | "sources">>
  try {
    settings = resolve(withAgentLevels(action, action.optsWithGlobals()), {
      env,
      needsProfile: false,
      readOnly: true,
      kind: path[0] === "bot" ? "bot" : "personal",
    })
  } catch {
    // A configuration that needs repair, or a profile that is not here: the command's own context says so.
    return
  }
  const { profile, permissions } = settings
  if (profile === undefined || !permissions || settings.sources?.profile === NONE_NAMED) return
  const info = { path, ...metaOf(action) }
  const judged = judgeCommand(
    info,
    permissions,
    keyOf,
    undefined,
    false,
    false,
    undefined,
    () => !changesSource(action),
  )
  const refusal = availabilityRefusal(info, judged, {
    profile,
    command: app.command,
    levels: permissions,
    permissionSources: settings.permissionSources ?? {},
  })
  if (refusal) throw refusal
}
