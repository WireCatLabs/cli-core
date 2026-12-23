import { readFileSync } from "node:fs"
import { join } from "node:path"
import { CliError, isCliError, resolvePaths, writeSecurely } from "@wirecat/cli-base"
import { acquireLock } from "../files/lock.js"
import type { AppIdentity } from "../ports/app.js"

/** One run of a tool's transcribe command over a profile's calls. */
export interface TranscriptionRun {
  /** The calls to hear in this order: those that never failed first, then the ones whose last try is oldest. */
  queue<T extends { externalId: string }>(calls: readonly T[]): T[]
  failed(externalId: string): void
  transcribed(externalId: string): void
  end(): Promise<void>
}

export const transcriptionRunPath = (app: AppIdentity, profile: string, env: NodeJS.ProcessEnv): string =>
  join(resolvePaths({ appName: app.appName, prefix: app.envPrefix, env }).state, "transcribe", `${profile}.json`)

const readFailed = (path: string): Map<string, number> => {
  try {
    const { failed } = JSON.parse(readFileSync(path, "utf8")) as { failed?: unknown }
    return new Map(Object.entries(failed ?? {}).filter((entry): entry is [string, number] => Number.isFinite(entry[1])))
  } catch {
    return new Map()
  }
}

/**
 * Holds the profile's transcription until `end`, and refuses while another run holds it: two at once would hear, and
 * pay for, the same calls. What failed is remembered between runs, so a call that fails each time does not take the
 * run's limit from the older calls behind it.
 */
export const transcriptionRun = async (
  { app, profile, env, signal }: { app: AppIdentity; profile: string; env: NodeJS.ProcessEnv; signal?: AbortSignal },
  now: () => number = Date.now,
): Promise<TranscriptionRun> => {
  const path = transcriptionRunPath(app, profile, env)
  const lock = await acquireLock(`${path}.lock`, signal ? { signal } : {}).catch((error: unknown) => {
    if (!isCliError(error) || error.details.reason !== "file.locked") throw error
    throw new CliError(
      error.code,
      `another transcription of profile ${profile} is running; run this again when it ends`,
      error.details,
    )
  })
  const failed = readFailed(path)
  const save = () => writeSecurely(path, `${JSON.stringify({ failed: Object.fromEntries(failed) })}\n`, 0o600)
  return {
    queue: (calls) => calls.toSorted((a, b) => (failed.get(a.externalId) ?? 0) - (failed.get(b.externalId) ?? 0)),
    failed: (externalId) => {
      failed.set(externalId, now())
      save()
    },
    transcribed: (externalId) => {
      if (failed.delete(externalId)) save()
    },
    end: () => lock.release(),
  }
}
