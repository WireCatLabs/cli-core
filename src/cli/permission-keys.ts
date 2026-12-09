import { CliError } from "@wirecat/cli-base"
import type { Command } from "commander"
import {
  AUTHORITY_KEY,
  CEILING_KEY,
  DEFAULT_PERMISSIONS,
  KEYED_UNDER_HOUSEKEEPING,
  keyForCommand,
  type Level,
  type PermissionKey,
  WRITE_KEYS,
} from "../sends/permissions.js"
import { type ConfigIssue, issueMessage, permissionIssues, publicIssue } from "./config-issues.js"
import { declaredPaths, detachedGroup, isUnbuilt } from "./lazy-command.js"
import type { Settings } from "./settings.js"

export type PermissionKeyOf = (command: Command) => PermissionKey | null | undefined

/**
 * A CLI that is not a messenger names its own keys: each command is checked against its own path, and the
 * messenger's resources and write keys mean nothing to it (drive's model). `settingsFor(app, { permissions })` takes it.
 */
export interface CommandPermissions {
  /** The key a command path is checked against; `null` for housekeeping, which no level stops. */
  keyOf: (path: readonly string[]) => PermissionKey | null
  /** Keys a command checks inside itself, beyond its own path: `api.calendar.events.insert`. */
  extra: readonly PermissionKey[]
  /** cli-core's built-in levels and the CLI's own; they only ever tighten. */
  defaults: Readonly<Record<PermissionKey, Level>>
  /**
   * The other keys a command's real run checks, so its `--dry-run` preview shows each: gcal's `api.calendar.*`. A
   * key with `when` is checked only for some arguments, such as a stage that closes a deal: shown, never refused.
   */
  alsoChecks?: (path: readonly string[]) => readonly (PermissionKey | ConditionalKey)[]
  /**
   * Keys a CLI no longer checks, each with what replaced it. A saved one is ignored with a warning instead of
   * stopping every command, because the CLI's own docs once told owners to save it; `config set` and
   * `--permission` still refuse it as unknown. Never a known key. `commandPermissions` drops it, since its stable
   * signature cannot grow in a patch: set it beside what that returns.
   */
  retired?: Readonly<Record<PermissionKey, string>>
}

/** A key a write checks only when its arguments ask for it; `when` says which, in a few words. */
export interface ConditionalKey {
  key: PermissionKey
  when: string
}

/** Either way of naming a program's keys: a messenger's per-command mapping, or a declared CLI's own. @experimental */
export type PermissionKeySource = PermissionKeyOf | CommandPermissions

const HOUSEKEEPING = new Set([
  "help",
  "guide",
  "config",
  "session",
  "doctor",
  "commands",
  "complete",
  "upgrade",
  "skill",
  "mcp",
  "runs",
])

/** A command's own path is its key; the commands that look after the tool have none. */
export const commandPathKey = (path: readonly string[]): PermissionKey | null =>
  path[0] === undefined || (HOUSEKEEPING.has(path[0]) && !KEYED_UNDER_HOUSEKEEPING.has(path.join(".")))
    ? null
    : path.join(".")

export const commandPermissions = ({
  keyOf = commandPathKey,
  extra = [],
  defaults = {},
  alsoChecks,
}: Partial<CommandPermissions> = {}): CommandPermissions => ({
  keyOf,
  extra: [AUTHORITY_KEY, ...extra],
  defaults: { ...DEFAULT_PERMISSIONS, ...defaults },
  ...(alsoChecks ? { alsoChecks } : {}),
})

const pathOf = (command: Command): string[] => {
  const words: string[] = []
  for (let at: Command | null = command; at?.parent; at = at.parent) words.unshift(at.name())
  return words
}

const rootOf = (command: Command): Command => {
  let at = command
  while (at.parent) at = at.parent
  return at
}

/** With `detached`, an unbuilt lazy group is walked as built; without, it is left out for its declared paths. */
const everyCommand = (command: Command, detached = false): Command[] => {
  if (isUnbuilt(command)) return detached ? everyCommand(detachedGroup(command), true) : []
  return [command, ...command.commands.flatMap((child) => everyCommand(child, detached))]
}

const unbuiltGroups = (root: Command): Command[] => root.commands.filter(isUnbuilt)

/** The keys, walking unbuilt lazy groups as built when `detached`. */
const knownKeys = (
  command: Command,
  keyOf: PermissionKeySource | undefined,
  extra: readonly PermissionKey[],
  detached: boolean,
): Set<PermissionKey> => {
  const known = new Set<PermissionKey>()
  const add = (key: PermissionKey) => {
    for (let parts = key.split("."); parts.length > 0; parts = parts.slice(0, -1)) known.add(parts.join("."))
  }
  const root = rootOf(command)
  const own = typeof keyOf === "function" ? keyOf : undefined
  const byPath = typeof keyOf === "object" ? keyOf.keyOf : keyForCommand
  // A messenger's own mapping reads the command itself, so only a built group can answer it.
  const walked = detached || own !== undefined
  for (const one of everyCommand(root, walked)) {
    const mapped = own?.(one)
    const key = mapped === undefined ? byPath(pathOf(one)) : mapped
    if (key) add(key)
  }
  if (!walked)
    for (const group of unbuiltGroups(root))
      for (const path of declaredPaths(group)) {
        const key = byPath(path)
        if (key) add(key)
      }
  for (const key of [...(typeof keyOf === "object" ? keyOf.extra : WRITE_KEYS), ...extra]) add(key)
  return known
}

/**
 * The keys `permissions` may name: every command of the program, every write key, and each of their
 * parents. A key outside it is a typo that would otherwise do nothing. An unbuilt lazy group counts by the paths it
 * declares.
 * @experimental
 */
export const knownPermissionKeys = (
  command: Command,
  keyOf?: PermissionKeySource,
  extra: readonly PermissionKey[] = [],
): Set<PermissionKey> => knownKeys(command, keyOf, extra, false)

/**
 * The known and the moved keys for a check of `keys`. Only a key still unknown builds the program's lazy groups,
 * so its refusal reads exactly as with every command built: the declared paths are a shortcut, never the answer.
 */
export const permissionKeysFor = (
  command: Command,
  keyOf: PermissionKeySource | undefined,
  keys: readonly PermissionKey[],
): { known: Set<PermissionKey>; renamed: () => Map<PermissionKey, PermissionKey> } => {
  if (keys.length === 0) return { known: new Set(), renamed: () => new Map() }
  const quick = knownKeys(command, keyOf, [], false)
  const detached =
    unbuiltGroups(rootOf(command)).length > 0 && keys.some((key) => key !== CEILING_KEY && !quick.has(key))
  return {
    known: detached ? knownKeys(command, keyOf, [], true) : quick,
    renamed: () => movedKeys(command, detached),
  }
}

const RENAMED = new WeakMap<Command, ReadonlyMap<PermissionKey, PermissionKey>>()

/**
 * Old keys of commands that moved, on the group that moved them (the generated `api` group, `api.contacts-list` →
 * `api.contacts.list`): such a key is still refused like any unknown one (WC-CMD-8), and the refusal names the new key.
 */
export const markRenamedPermissionKeys = (command: Command, renamed: ReadonlyMap<PermissionKey, PermissionKey>) => {
  if (renamed.size > 0) RENAMED.set(command, renamed)
}

const movedKeys = (command: Command, detached: boolean): Map<PermissionKey, PermissionKey> =>
  new Map(everyCommand(rootOf(command), detached).flatMap((one) => [...(RENAMED.get(one) ?? [])]))

/** The moved keys of every command, an unbuilt lazy group's included. */
export const renamedPermissionKeys = (command: Command): Map<PermissionKey, PermissionKey> => movedKeys(command, true)

/** The known keys one level under the unknown key's parent, to name in the refusal. @experimental */
export const knownBeside = (key: PermissionKey, known: ReadonlySet<PermissionKey>): PermissionKey[] => {
  const parent = key.split(".").slice(0, -1).join(".")
  const depth = parent === "" ? 1 : parent.split(".").length + 1
  return [...known]
    .filter((one) => one.split(".").length === depth && (parent === "" || one.startsWith(`${parent}.`)))
    .sort()
}

/** @experimental */
export const unknownPermissionKeys = (
  levels: Readonly<Record<PermissionKey, unknown>>,
  known: ReadonlySet<PermissionKey>,
): PermissionKey[] => Object.keys(levels).filter((key) => key !== CEILING_KEY && !known.has(key))

/**
 * Every unknown permission key saved in the file, in every section and profile, with the unset that removes it.
 * @experimental
 */
export const unknownPermissionIssues = (
  command: Command,
  settings: Pick<Settings, "configPath" | "savedPermissions" | "permissions" | "permissionSources" | "profile">,
  tool: string,
  keyOf?: PermissionKeySource,
): ConfigIssue[] => {
  const saved =
    settings.savedPermissions ??
    Object.keys(settings.permissions)
      .filter((key) => key !== CEILING_KEY && settings.permissionSources[key] !== "flag")
      .map((key) => ({ key, at: ["profiles", settings.profile, "permissions", key] }))
  const { known, renamed } = permissionKeysFor(
    command,
    keyOf,
    saved.map(({ key }) => key),
  )
  return permissionIssues(saved, known, { file: settings.configPath, tool }, renamed()).map((issue) => {
    const why = retiredWhy(keyOf, issue)
    return publicIssue(why === undefined ? issue : { ...issue, what: `${issue.key} is ignored: ${why}` })
  })
}

const retiredWhy = (keyOf: PermissionKeySource | undefined, issue: ConfigIssue): string | undefined => {
  const retired = typeof keyOf === "object" ? keyOf.retired : undefined
  const key = issue.key?.replace(/^permissions\./u, "")
  return key === undefined || !retired || !Object.hasOwn(retired, key) ? undefined : retired[key]
}

/**
 * A saved key no command checks would do nothing, so the command refuses to run and names the unset that removes
 * it. A `--permission` key is checked too: it is no file's, so the flag is the fix.
 * @experimental
 */
export const refuseUnknownPermissionKeys = (
  command: Command,
  settings: Pick<Settings, "configPath" | "savedPermissions" | "permissions" | "permissionSources" | "profile">,
  tool: string,
  keyOf?: PermissionKeySource,
  warn?: (line: string) => void,
): void => {
  const found = unknownPermissionIssues(command, settings, tool, keyOf)
  for (const issue of found)
    if (retiredWhy(keyOf, issue) !== undefined)
      warn?.(`${issue.what}${issue.fix ? `. Remove it with \`${issue.fix}\`` : ""}`)
  const issues = found.filter((issue) => retiredWhy(keyOf, issue) === undefined)
  if (issues.length > 0) throw new CliError("configuration_error", issueMessage(issues), { permission: issues[0]?.key })
  const flagged = Object.keys(settings.permissions).filter((key) => settings.permissionSources[key] === "flag")
  const { known, renamed } = permissionKeysFor(command, keyOf, flagged)
  const [key] = unknownPermissionKeys(Object.fromEntries(flagged.map((one) => [one, true])), known)
  if (key === undefined) return
  const now = renamed().get(key)
  throw new CliError(
    "validation_error",
    `--permission ${key} names no command${now === undefined ? "" : `: its command moved, so use ${now}`}`,
    { permission: key },
  )
}
