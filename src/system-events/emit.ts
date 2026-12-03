import { existsSync } from "node:fs"
import { CliError, isCliError } from "@wirecat/cli-base"
import { failureKey } from "../errors/failures.js"
import { enclosingRunId, processRun } from "../runs/scope.js"
import { storePath } from "../store/path.js"
import type { SystemEventInput } from "../store/store.js"
import { emitToFile } from "../store/store.js"
import type { AccountKey } from "../store/types.js"

/** Where an event goes, with the account the command runs for when it has one. */
export type WithEventStore = <T>(
  work: (
    store: { systemEvents: { emit(input: SystemEventInput): Promise<unknown> } },
    account?: AccountKey,
  ) => Promise<T>,
) => Promise<T>

/**
 * The shared store's file, written only when it exists: nothing creates a store to say how a run went. The account,
 * when given, is looked up there; one the store does not know yet leaves the event without it.
 */
export const storeIfHeld =
  (env: NodeJS.ProcessEnv, account?: () => AccountKey | undefined): WithEventStore =>
  (work) => {
    const path = storePath(env)
    if (!existsSync(path)) throw new CliError("not_found", "no store to record the event in")
    return work({ systemEvents: { emit: (input) => emitToFile(path, input) } }, account?.())
  }

/**
 * Records an event and never fails the command it runs in: the event explains the work, it is not the work. A
 * read-only store, a busy one or a build whose store predates the table all leave it unwritten.
 */
export const emitQuietly = async (withStore: WithEventStore, input: SystemEventInput): Promise<void> => {
  try {
    const run = input.run ?? enclosingRunId() ?? processRun()?.runId
    await withStore((store, account) =>
      store.systemEvents.emit({
        ...input,
        ...(run ? { run } : {}),
        ...(input.account === undefined && account ? { account } : {}),
      }),
    )
  } catch {}
}

/** The code and reason of a failure, never its message: a service's refusal can quote what it refused. */
export const failureData = (error: unknown): { code: string; reason?: string } => {
  const reason = isCliError(error) ? error.details.reason : undefined
  return { code: failureKey(error), ...(typeof reason === "string" ? { reason } : {}) }
}

/** A sign-in the computer held and the service refused; `session.missing` was never one. */
export const isExpiredSignIn = (error: unknown): boolean =>
  isCliError(error) && error.code === "authentication_error" && error.details.reason !== "session.missing"

export interface SyncEvents {
  started(): Promise<void>
  finished(counts?: { fetched?: number; chats?: number; failed?: number }): Promise<void>
  /** `sync.failed`, and `auth.expired` beside it when the service refused the sign-in; a cancel is a finish. */
  failed(error: unknown): Promise<void>
}

/** One `sync.started` and one end per sync command or catch-up, never per message. */
export const syncEvents = (
  withStore: WithEventStore,
  about: Omit<SystemEventInput, "type" | "data"> & { what: string },
  now: () => number = Date.now,
): SyncEvents => {
  const { what, ...where } = about
  const began = now()
  // A step after the fetch can still throw; the sync has said how it ended by then.
  let ended = false
  return {
    started: () => emitQuietly(withStore, { ...where, type: "sync.started", data: { what } }),
    finished: async (counts = {}) => {
      if (ended) return
      ended = true
      await emitQuietly(withStore, { ...where, type: "sync.finished", data: { what, ...counts, ms: now() - began } })
    },
    failed: async (error) => {
      if (ended) return
      ended = true
      const data = failureData(error)
      // Stopped on purpose is how a sync ends, not how it breaks.
      const type = data.code === "cancelled" ? "sync.finished" : "sync.failed"
      await emitQuietly(withStore, { ...where, type, data: { what, ...data, ms: now() - began } })
      if (isExpiredSignIn(error)) await emitQuietly(withStore, { ...where, type: "auth.expired", data })
    },
  }
}
