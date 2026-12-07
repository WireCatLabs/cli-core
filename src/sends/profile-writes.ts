import { CliError, isCliError } from "@wirecat/cli-base"
import { type AppIdentity, envName } from "../ports/app.js"
import { profilesHere } from "../ports/profiles.js"
import type { Warn } from "../runs/events.js"
import { type Asker, type GuardSettings, guardFor, type SendGuard } from "./guard.js"
import { guardedWrite } from "./guarded.js"
import { keyedGuard } from "./keyed-guard.js"
import { DEFAULT_PERMISSIONS, type Level, levelFor, type PermissionKey } from "./permissions.js"

/** What a CLI hands a service's writes (a CRM's, a site's, a tracker's) for one profile. */
export interface ProfileWrites {
  app: AppIdentity
  /**
   * The profile's levels, read on every write so a config change applies at once. A service limits its own rate, so
   * `sendsPerHour` is not read: the guard is there for the levels and the journal.
   */
  settings: () => Omit<GuardSettings, "sendsPerHour"> &
    Partial<Pick<GuardSettings, "sendsPerHour">> & { configuredProfiles?: readonly string[] }
  env?: NodeJS.ProcessEnv
  warn?: Warn
}

/**
 * `<PREFIX>_TOKEN` signs in whichever profile runs. With several profiles here, a write under one could go out as
 * another's account, so it is refused; nothing picks the account for the owner. Only the variable's name is said.
 */
export const refuseSharedToken = (
  app: AppIdentity,
  env: NodeJS.ProcessEnv,
  configured: readonly string[] = [],
): void => {
  const variable = envName(app, "TOKEN")
  if (!env[variable]) return
  const profiles = profilesHere(app, configured, env)
  if (profiles.length < 2) return
  throw new CliError(
    "configuration_error",
    `${variable} is set and signs in every profile, and this computer has ${profiles.length} (${profiles.join(", ")}): ` +
      `a write could go out as another account than the profile you named. Unset ${variable} and sign each ` +
      `profile in with \`${app.command} <profile> session start\`, or keep one profile`,
    { reason: "session.shared-token", profiles },
  )
}

const levelsOf = (writes: ProfileWrites, defaults: Readonly<Record<PermissionKey, Level>>) => {
  const settings = writes.settings()
  return { settings, defaults: { ...DEFAULT_PERMISSIONS, ...defaults, ...settings.permissionDefaults } }
}

/** The profile's guard over a write's own key and the keys its fields imply (`keyedGuard`). */
export const profileWriteGuard = (
  writes: ProfileWrites,
  ask: Asker,
  builtIn: Readonly<Record<PermissionKey, Level>>,
  extra: readonly PermissionKey[],
): SendGuard => {
  const { settings, defaults } = levelsOf(writes, builtIn)
  refuseSharedToken(writes.app, writes.env ?? process.env, settings.configuredProfiles)
  return keyedGuard(
    (asker) =>
      guardFor(
        writes.app,
        { ...settings, sendsPerHour: Number.MAX_SAFE_INTEGER, permissionDefaults: defaults },
        writes.warn ?? (() => {}),
        writes.env,
        asker,
      ),
    ask,
    (key) => levelFor(settings.permissions, key, defaults).level,
    extra,
  )
}

/**
 * The keys at level `ask`: the owner is asked about them here, so a writer over the `api` group need not ask again. A
 * key at `allow` was asked about by nobody and confirms nothing.
 */
export const askedKeys = (
  writes: ProfileWrites,
  builtIn: Readonly<Record<PermissionKey, Level>>,
  keys: readonly PermissionKey[],
): PermissionKey[] => {
  const { settings, defaults } = levelsOf(writes, builtIn)
  return keys.filter((key) => levelFor(settings.permissions, key, defaults).level === "ask")
}

export interface ProfileWrite {
  writes: ProfileWrites
  ask: Asker
  builtIn: Readonly<Record<PermissionKey, Level>>
  /** The command's own key, its path. */
  key: PermissionKey
  /** Keys the write's fields imply, checked with it. */
  extra?: readonly PermissionKey[]
  operationId: string
  /** Where to look before writing again: "the tracker". */
  where: string
}

/**
 * One write of a domain writer (a tracker's, a code host's) through the profile's guard: refused, asked or let through
 * by its keys, journaled on every outcome, and sent once. `act` gets the keys asked here, so a writer over the `api`
 * group does not ask them again. An error with `sent: true` (the service wrote, then its answer could not be used)
 * and a lost answer both tell the owner to look before writing again.
 */
export const profileWrite = async <T>(write: ProfileWrite, act: (confirmed: PermissionKey[]) => Promise<T>) => {
  const { writes, ask, builtIn, key, operationId } = write
  const extra = write.extra ?? []
  try {
    const confirmed = askedKeys(writes, builtIn, [key, ...extra])
    const done = await guardedWrite(
      profileWriteGuard(writes, ask, builtIn, extra),
      { chatId: null, kind: "edit", key, operationId },
      async () => {
        try {
          return { record: await act(confirmed), unread: null }
        } catch (error) {
          if (isCliError(error) && error.details.sent === true) return { record: null, unread: error }
          throw error
        }
      },
    )
    if (done.unread)
      throw new CliError(done.unread.code, `${done.unread.message} — sync to store it, do not write it again`, {
        ...done.unread.details,
        operation_id: operationId,
      })
    return done.record as T
  } catch (error) {
    if (!isCliError(error) || error.code !== "outcome_unknown") throw error
    throw new CliError(
      "outcome_unknown",
      `${error.message} — sync and look at ${write.where} before writing again: a repeat may write it twice`,
      { ...error.details, operation_id: operationId },
    )
  }
}
