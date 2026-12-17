import { existsSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { CliError, CREDENTIALS_UNREACHABLE, isCliError } from "@wirecat/cli-base"
import type { ServeNotice } from "./serve-notice.js"

/** The first look again after the keyring did not answer, doubled each time up to the cap. */
export const KEYRING_FIRST_WAIT_MS = 30_000
export const KEYRING_LONGEST_WAIT_MS = 5 * 60_000

/** @experimental */
export const keyringBackoff = (attempt: number) =>
  Math.min(KEYRING_FIRST_WAIT_MS * 2 ** attempt, KEYRING_LONGEST_WAIT_MS)

/**
 * A sign-in that is there but out of reach: a locked keyring, or a session bus that does not answer yet.
 * @experimental
 */
export const isLockedKeyring = (error: unknown) => isCliError(error) && error.details.reason === CREDENTIALS_UNREACHABLE

/** @experimental */
export interface KeyringWaiting {
  reason: string
  since: string
}

/** Why a keyring is out of reach for good, told from the environment: the error names no cause of its own. */
export type SessionBusGap = "no_session_bus" | "session_bus_disabled"

/**
 * On Linux the keyring is reached over the session bus, found by `DBUS_SESSION_BUS_ADDRESS` or else by
 * `$XDG_RUNTIME_DIR/bus`. Without either, or with the bus turned off, no unlock ever lets serve read its sign-in.
 */
export const sessionBusGap = (
  env: NodeJS.ProcessEnv,
  {
    platform = process.platform,
    exists = existsSync,
  }: { platform?: NodeJS.Platform; exists?: (path: string) => boolean } = {},
): SessionBusGap | undefined => {
  if (platform !== "linux") return undefined
  const address = env.DBUS_SESSION_BUS_ADDRESS
  if (address?.startsWith("disabled:")) return "session_bus_disabled"
  if (address) return undefined
  const runtime = env.XDG_RUNTIME_DIR
  return runtime && exists(join(runtime, "bus")) ? undefined : "no_session_bus"
}

/**
 * The error a serve ends with instead of waiting, when the keyring is out of reach because of how it was started:
 * waiting for an unlock that cannot help told the owner to log in to a desktop that was already open.
 * @experimental
 */
export const keyringOutOfReach = (
  command: string,
  env: NodeJS.ProcessEnv,
  options?: { platform?: NodeJS.Platform; exists?: (path: string) => boolean },
): CliError | undefined => {
  const gap = sessionBusGap(env, options)
  if (gap === undefined) return undefined
  const why =
    gap === "session_bus_disabled"
      ? "DBUS_SESSION_BUS_ADDRESS starts with disabled:, which turns the session bus off for this run"
      : env.XDG_RUNTIME_DIR
        ? `DBUS_SESSION_BUS_ADDRESS is unset and ${join(env.XDG_RUNTIME_DIR, "bus")} does not exist`
        : "neither DBUS_SESSION_BUS_ADDRESS nor XDG_RUNTIME_DIR is set"
  const fix =
    gap === "session_bus_disabled"
      ? "unset DBUS_SESSION_BUS_ADDRESS"
      : "from cron or ssh, set XDG_RUNTIME_DIR=/run/user/$(id -u)"
  return new CliError(
    "configuration_error",
    `${command} serve cannot reach the keyring: ${why}, so it has no session bus, and unlocking the keyring would not ` +
      `help. Start it through its unit (\`${command} <profile> server start\`) or from the desktop session, or ${fix}`,
    { reason: "serve.no-session-bus" },
  )
}

/**
 * A keyring locked at boot or after a screen lock used to end serve, and the unit's start limit then left it down
 * until someone started it by hand (36 hours on 2026-12-14). Now serve stays up and looks again, said once when it
 * starts waiting and once when it connects again, never on each look.
 * @experimental
 */
export const keyringWait = ({
  warn,
  note,
  onWaiting,
  stop,
  backoff = keyringBackoff,
}: {
  warn: (notice: ServeNotice) => void
  note: (notice: ServeNotice) => void
  /** The state to show in `server status`; connecting again writes the lock afresh, without it. */
  onWaiting: (waiting: KeyringWaiting) => void
  stop: AbortSignal
  backoff?: (attempt: number) => number
}) => {
  let waiting: KeyringWaiting | undefined
  let attempt = 0
  return {
    /**
     * Waits before the next look; false when serve was asked to stop meanwhile. `failure`, the error that started
     * the wait, is quoted at a terminal; a log record keeps only its code.
     */
    wait: async (failure?: unknown): Promise<boolean> => {
      if (!waiting) {
        waiting = { reason: CREDENTIALS_UNREACHABLE, since: new Date().toISOString() }
        onWaiting(waiting)
        warn({
          code: "keyring_waiting",
          errorCode: CREDENTIALS_UNREACHABLE,
          text:
            "the keyring is locked or out of reach, so serve cannot read this profile's sign-in; it stays up and " +
            `tries again every ${Math.round(backoff(0) / 1000)} s to ${Math.round(KEYRING_LONGEST_WAIT_MS / 60_000)} min ` +
            "and goes on by itself once the keyring is unlocked (log in to the desktop session)" +
            (failure instanceof Error ? ` — ${failure.message}` : ""),
        })
      }
      const ms = backoff(attempt)
      attempt += 1
      try {
        await sleep(ms, undefined, { signal: stop })
      } catch {
        return false
      }
      return !stop.aborted
    },
    /** True between the first failed look and the connection after it. */
    waiting: () => waiting !== undefined,
    /** Serve connected: if it had been waiting, say so once and start the next wait from the first step. */
    connected: () => {
      if (!waiting) return
      const since = waiting.since
      waiting = undefined
      attempt = 0
      note({
        code: "keyring_unlocked",
        text: `the keyring answered again; serve connected after waiting since ${since}`,
      })
    },
  }
}
