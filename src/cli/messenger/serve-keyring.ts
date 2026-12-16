import { setTimeout as sleep } from "node:timers/promises"
import { CREDENTIALS_UNREACHABLE, isCliError } from "@wirecat/cli-base"
import type { ServeNotice } from "./serve-notice.js"

/** The first look again after the keyring did not answer, doubled each time up to the cap. */
export const KEYRING_FIRST_WAIT_MS = 30_000
export const KEYRING_LONGEST_WAIT_MS = 5 * 60_000

export const keyringBackoff = (attempt: number) =>
  Math.min(KEYRING_FIRST_WAIT_MS * 2 ** attempt, KEYRING_LONGEST_WAIT_MS)

/** A sign-in that is there but out of reach: a locked keyring, or a session bus that does not answer yet. */
export const isLockedKeyring = (error: unknown) => isCliError(error) && error.details.reason === CREDENTIALS_UNREACHABLE

export interface KeyringWaiting {
  reason: string
  since: string
}

/**
 * A keyring locked at boot or after a screen lock used to end serve, and the unit's start limit then left it down
 * until someone started it by hand (36 hours on 2026-12-14). Now serve stays up and looks again, said once when it
 * starts waiting and once when it connects again, never on each look.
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
    /** Waits before the next look; false when serve was asked to stop meanwhile. */
    wait: async (): Promise<boolean> => {
      if (!waiting) {
        waiting = { reason: CREDENTIALS_UNREACHABLE, since: new Date().toISOString() }
        onWaiting(waiting)
        warn({
          code: "keyring_waiting",
          errorCode: CREDENTIALS_UNREACHABLE,
          text:
            "the keyring is locked or out of reach, so serve cannot read this profile's sign-in; it stays up and " +
            `tries again every ${Math.round(backoff(0) / 1000)} s to ${Math.round(KEYRING_LONGEST_WAIT_MS / 60_000)} min ` +
            "and goes on by itself once the keyring is unlocked (log in to the desktop session)",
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
