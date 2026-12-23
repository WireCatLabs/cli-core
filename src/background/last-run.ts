import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { errorCodes, writeSecurely } from "@wirecat/cli-base"
import type { Delivery } from "./deliver.js"
import type { ReportRun } from "./report/render.js"

export interface LastRun {
  at: string
  exitCode: number
  /** The run's output file: an agent's report, a command's log. */
  output: string
  /** Shared by every command the run started (`TRACEPARENT`), so `runs list` names them. */
  traceId?: string
  /** Why a failed run failed, in one line: the error's code and reason id, never its message. */
  reason?: string
  /** The `code` of the error the run printed, as run records keep it. */
  errorCode?: string
  /** How long the CLI asked to wait before it is tried again (`retry.after_ms` of a `rate_limited` error). */
  retryAfterMs?: number
  /** The first failure of the failures in a row, so "failing since" survives every retry. */
  failingSince?: string
  /** Failed runs in a row; absent once a run succeeds. */
  failures?: number
  /** What the run cost, as the harness reported it; absent when it reports none. */
  costUsd?: number
  /** The SHA-256 of a mail-gated agent's input, so a timer can tell the next input is the same one. */
  inputHash?: string
  /** The last time the timer did not start it, and why; a run after it clears this. */
  skipped?: { at: string; why: string; reason?: SkipReason }
  /** How the result went along each of the schedule's routes; a failed delivery never fails the run. */
  deliveries?: Delivery[]
  /** An agent's answer that was a `wirecat.report/1` document: its language, leaks, and what went wrong. */
  report?: ReportRun
}

/** Why a timer left a run out, as an id a translation can key on; `why` stays the English sentence. */
export const SKIP_REASONS = {
  costDayCap: "cost.day-cap",
  mailNone: "mail.none-new",
  mailBelowThreshold: "mail.below-threshold",
  mailSameInput: "mail.same-input",
  recordingsNone: "recordings.none-pending",
  recordingsSameInput: "recordings.same-input",
  agentRefused: "agent.refused",
} as const
export type SkipReason = (typeof SKIP_REASONS)[keyof typeof SKIP_REASONS]

const REASON_ID = /^[a-z0-9][a-z0-9.-]{0,79}$/

/**
 * Why a failed run failed, from the error object the CLI printed last: its code and reason id. Never the
 * message, which can name a chat or a person; the run's log keeps that. Any other line is another program's
 * text and is not kept either.
 */
export const failureOf = (
  stderr: string,
  exitCode: number,
): { reason: string; errorCode?: string; retryAfterMs?: number } => {
  for (const line of stderr.split("\n").reverse()) {
    try {
      const { code, reason, retry } =
        (JSON.parse(line) as { error?: { code?: unknown; reason?: unknown; retry?: { after_ms?: unknown } } }).error ??
        {}
      if ((errorCodes as readonly unknown[]).includes(code) && typeof reason === "string" && REASON_ID.test(reason)) {
        const after = retry?.after_ms
        return {
          reason: `${code} (${reason})`,
          errorCode: code as string,
          ...(code === "rate_limited" && typeof after === "number" && after > 0 ? { retryAfterMs: after } : {}),
        }
      }
    } catch {}
  }
  return { reason: `exit ${exitCode}` }
}

/** The one-line reason `failureOf` keeps, for a timer that reads a run's stderr itself. */
export const reasonOf = (stderr: string, exitCode = 1): string => failureOf(stderr, exitCode).reason

export const readRun = (path: string): LastRun | undefined => {
  try {
    return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as LastRun) : undefined
  } catch {
    return undefined
  }
}

/**
 * Writes one run's result to `path`, carrying the failure streak over from the run before. Any CLI's own
 * timer can call this, so `failingNotice` reads every tool's background runs the same way.
 */
export const recordRun = (
  path: string,
  run: {
    at: string
    exitCode: number
    output: string
    traceId?: string
    reason?: string
    errorCode?: string
    costUsd?: number
    inputHash?: string
  },
): LastRun => {
  const before = readRun(path)
  const { reason, errorCode, ...rest } = run
  const last: LastRun =
    run.exitCode === 0
      ? rest
      : {
          ...rest,
          ...(reason === undefined ? {} : { reason }),
          ...(errorCode === undefined ? {} : { errorCode }),
          failingSince: before?.exitCode ? (before.failingSince ?? before.at) : run.at,
          failures: before?.exitCode ? (before.failures ?? 1) + 1 : 1,
        }
  writeSecurely(path, `${JSON.stringify(last, null, 2)}\n`, 0o600)
  return last
}

export const rewriteRun = (path: string, last: LastRun): LastRun => {
  writeSecurely(path, `${JSON.stringify(last, null, 2)}\n`, 0o600)
  return last
}

/**
 * Notes that a schedule was refused, for `schedule list` and `failingNotice`. One that never ran has no result to put
 * the note on, so the refusal is its first, failed run.
 */
export const recordRefusal = (file: string, why: string, reason: SkipReason, at = new Date()): void => {
  const path = join(file, "..", "last.json")
  if (!readRun(path))
    recordRun(path, {
      at: at.toISOString(),
      exitCode: 1,
      output: file,
      reason: `permission_error (${reason})`,
      errorCode: "permission_error",
    })
  recordSkip(file, why, reason, at)
}

/** Notes on the last run that the timer left this one out, keeping that run's result. */
export const recordSkip = (file: string, why: string, reason: SkipReason, at = new Date()): void => {
  const path = join(file, "..", "last.json")
  const before = readRun(path)
  // A timer ticking every few minutes would rewrite the file for the same cause each time.
  if (!before || before.skipped?.reason === reason) return
  writeSecurely(
    path,
    `${JSON.stringify({ ...before, skipped: { at: at.toISOString(), why, reason } }, null, 2)}\n`,
    0o600,
  )
}
