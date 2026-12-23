/** How long a cancelled command may take to stop on its own before the process ends anyway. */
export const CANCEL_GRACE_MS = 5000
/**
 * The same for a command that ends itself after a signal: serve closes its connection and gives up its lock, a schedule
 * run waits for its child (`KILL_AFTER_MS`) and keeps the result. Below the 15 s `upgrade` waits for a server to stop.
 */
export const SHUTDOWN_GRACE_MS = 12_000

let ms = CANCEL_GRACE_MS

/** What this process's command gets once a signal comes; `startCli` reads it then, and ends the process after it. */
export const stopGrace = {
  ms: () => ms,
  reset: () => {
    ms = CANCEL_GRACE_MS
  },
}

/** A phase that a signal ends and the command outlives: from here on the process waits `SHUTDOWN_GRACE_MS`. */
export const phaseUntilStopped = (): AbortController => {
  ms = SHUTDOWN_GRACE_MS
  return new AbortController()
}
