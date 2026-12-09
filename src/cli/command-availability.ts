import { CliError } from "@wirecat/cli-base"
import type { CommandInfo } from "@wirecat/cli-base/commands"
import { writes } from "@wirecat/cli-base/standards"
import { ceilingRefusal, levelRefusal, OWNER_RUNS_IT } from "../sends/guard.js"
import {
  AUTHORITY_KEY,
  authorityAllowed,
  BOT_API_KEY,
  botApiAllowed,
  CEILING_KEY,
  isBotApi,
  keyForCommand,
  type Level,
  levelFor,
  type PermissionKey,
  readKeysForCommand,
} from "../sends/permissions.js"
import { changesMessenger } from "./effects.js"
import type { CommandPermissions } from "./permission-keys.js"

export type AvailabilityCommand = Pick<CommandInfo, "path" | "effects" | "lifetime" | "reaches">
export interface DiscoveredCommand extends CommandInfo {
  availability?: CommandAvailability
  /** What `--help` prints, in `commands --json` only, so a lint can check the help against its cap. */
  help_bytes?: number
  help_lines?: number
  commands: readonly DiscoveredCommand[]
}

export interface CommandAvailability {
  available: boolean
  reason?: string
  /** The permission key the profile judges this command by; absent when no key governs it. */
  permission?: string
  /** The profile's level for that key, so a caller sees `readonly` and `ask` before it runs anything. */
  level?: Level
  /** What `ask` means for an agent's call: it runs without a question (WC-MCP-7). */
  over_mcp?: string
}

/** Over MCP nobody is at a terminal to answer, so `ask` goes ahead; the client's approval of the call is the prompt. */
export const ASK_OVER_MCP =
  "runs without asking: over MCP the client's approval of this call is the owner's only prompt (WC-MCP-7)"

/** Why a command is refused: the read-only lock, `mcp.authority`, `bot.api`, its own key, or a key it reads. */
export type RefusalCause = "lock" | "authority" | "bot-api" | "level" | "read"

export interface Judgement {
  availability: CommandAvailability
  cause?: RefusalCause
}

/**
 * The keys beyond its own that a declared CLI's command always checks (`alsoChecks`), as a messenger's command checks
 * `readKeysForCommand`: `deny` on one stops it. A key with `when` depends on the arguments, so it is never refused here.
 */
export const alwaysAlsoChecked = (declared: CommandPermissions, path: readonly string[]): PermissionKey[] =>
  (declared.alsoChecks?.(path) ?? []).flatMap((one) => (typeof one === "string" ? [one] : []))

/** Discovery and execution use the same permission decision. */
export const commandAvailability = (...args: Parameters<typeof judgeCommand>): CommandAvailability =>
  judgeCommand(...args).availability

/** `commandAvailability` with the cause of a refusal, which `availabilityRefusal` words as the terminal does. */
export const judgeCommand = (
  info: AvailabilityCommand,
  levels: Readonly<Record<PermissionKey, Level>>,
  keyOf?: (path: readonly string[]) => PermissionKey | null | undefined,
  authority?: (path: readonly string[]) => boolean,
  readOnly = false,
  mcp = true,
  declared?: CommandPermissions,
  /** Whether a command changes only this computer (`staysLocalAt`): a `readonly` level lets it run. */
  fetches?: (path: readonly string[]) => boolean,
  /** Whether the read-only lock refuses it as a change of the store (`storeChangeAt`). */
  storeChange?: (path: readonly string[]) => boolean,
): Judgement => {
  const declaredKey = declared?.keyOf(info.path)
  const key = declared ? declaredKey : (keyOf?.(info.path) ?? keyForCommand(info.path))
  const { level } = key ? levelFor(levels, key, declared?.defaults) : { level: "allow" as const }
  const judged = { ...(key ? { permission: key } : {}), level }
  const blocked = (cause: RefusalCause, reason: string, permission?: string): Judgement => ({
    cause,
    availability: {
      available: false,
      reason,
      ...judged,
      ...(permission && permission !== judged.permission
        ? { permission, level: levelFor(levels, permission, declared?.defaults).level }
        : {}),
    },
  })
  // As `refuseByCommandPermissions` judges it before the run: a keyed write to the service, or undeclared effects.
  const declaredChange = Boolean(declaredKey) && (info.effects === undefined || info.effects.remote === "write")
  if (
    readOnly &&
    (changesMessenger(info) || declaredChange || authority?.(info.path) || storeChange?.(info.path) === true)
  )
    return blocked("lock", "the read-only lock blocks this change")
  if (mcp && authority?.(info.path) && !authorityAllowed(levels))
    return blocked("authority", `the profile keeps ${AUTHORITY_KEY} off`, AUTHORITY_KEY)
  if (mcp && isBotApi(info.path) && !botApiAllowed(levels))
    return blocked("bot-api", `the profile requires ${BOT_API_KEY}: allow`, BOT_API_KEY)
  if (level === "deny") return blocked("level", `the profile denies ${key}`)
  if (level === "readonly" && writes(info.effects) && fetches?.(info.path) !== true)
    return blocked("level", `${key} is readonly in this profile`)
  const denied = (declared ? alwaysAlsoChecked(declared, info.path) : readKeysForCommand(info.path)).find(
    (read) => levelFor(levels, read, declared?.defaults).level === "deny",
  )
  if (denied) return blocked("read", `the profile denies ${denied}`, denied)
  return { availability: { available: true, ...judged, ...(mcp && level === "ask" ? { over_mcp: ASK_OVER_MCP } : {}) } }
}

/** What the refusal names: the profile, the CLI's command word, and where each level came from. */
export interface RefusalContext {
  profile: string
  /** `tg`. */
  command: string
  levels: Readonly<Record<PermissionKey, Level>>
  permissionSources: Readonly<Record<PermissionKey, string>>
  defaults?: Readonly<Record<PermissionKey, Level>>
  /** A CLI that declares its own keys words a `deny` as "denies", never as "does not let … write". */
  declared?: boolean
}

/** `deny` on a key: the command does not run, and the owner's fix line says which key to lift. */
export const deniedRefusal = (
  { profile, command, permissionSources }: Pick<RefusalContext, "profile" | "command" | "permissionSources">,
  key: PermissionKey,
  named: PermissionKey | null,
  fix = `${command} ${profile} config set permissions.${key} allow`,
): CliError =>
  new CliError(
    "permission_error",
    `profile ${profile} denies ${key} (permissions.${named} is deny, from the ` +
      `${permissionSources[named ?? ""] ?? "default"}); ${OWNER_RUNS_IT}; to allow it: ${fix}`,
    { permission: key, reason: "permission.level", setting: `permissions.${key}` },
  )

/** `mcp.authority` keeps a command that changes what a later run may do from an agent. */
export const authorityRefusal = (command: string, path: readonly string[], profile: string): CliError =>
  new CliError(
    "permission_error",
    `\`${command} ${path.join(" ")}\` changes what a later run may do, and this profile keeps that from agents ` +
      `(${AUTHORITY_KEY}); ${OWNER_RUNS_IT}; to allow it, in a terminal: ` +
      `\`${command} ${profile} config set${path[0] === "bot" ? " --bot" : ""} permissions.${AUTHORITY_KEY} allow\``,
    { permission: AUTHORITY_KEY, sent: false },
  )

/** `bot.api` keeps the raw Bot API from an agent. */
export const botApiRefusal = (command: string, path: readonly string[], profile: string): CliError =>
  new CliError(
    "permission_error",
    `\`${command} ${path.join(" ")}\` calls the Bot API directly, past the send guard and the recipient list, ` +
      `and this profile keeps that from agents (${BOT_API_KEY}); ${OWNER_RUNS_IT}; to allow it, in a terminal: ` +
      `\`${command} ${profile} config set --bot permissions.${BOT_API_KEY} allow\``,
    { permission: BOT_API_KEY, sent: false },
  )

/**
 * The refusal a terminal gives for a judgement, so an agent's call says the same, fix line included. The lock has no
 * wording here: the run refuses it in the terminal's own words (`undefined`).
 */
export const availabilityRefusal = (
  info: AvailabilityCommand,
  { availability, cause }: Judgement,
  context: RefusalContext,
): CliError | undefined => {
  if (availability.available || cause === "lock") return undefined
  const key = availability.permission
  if (cause === undefined || key === undefined)
    return new CliError("permission_error", `${info.path.join(" ")}: ${availability.reason}`, { sent: false })
  if (cause === "authority") return authorityRefusal(context.command, info.path, context.profile)
  if (cause === "bot-api") return botApiRefusal(context.command, info.path, context.profile)
  const { level, key: named } = levelFor(
    context.levels,
    key,
    cause === "level" || context.declared ? context.defaults : undefined,
  )
  if (named === CEILING_KEY) return ceilingRefusal(key, context.command, context.permissionSources[CEILING_KEY])
  // A bot keeps its own section of the file: its fix names it.
  const fix =
    info.path[0] === "bot"
      ? `${context.command} ${context.profile} config set --bot permissions.${key} allow`
      : undefined
  if (level === "deny" && (cause === "read" || context.declared || !changesMessenger(info)))
    return deniedRefusal(context, key, named, fix)
  return levelRefusal(
    {
      profile: context.profile,
      command: context.command,
      key,
      level,
      named,
      permissionSources: context.permissionSources,
    },
    fix,
  )
}
