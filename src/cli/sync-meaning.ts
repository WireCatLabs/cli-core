import { type ErrorCode, isCliError } from "@wirecat/cli-base"
import type { Missing, NextStep } from "@wirecat/cli-base/standards"
import { Option } from "commander"
import { nextStep } from "./steps.js"

/** Embedding after a sync is the default now; `--embed` stays accepted so the lines timers and skills hold still run. */
export const formerEmbedOption = (): Option =>
  new Option("--embed", "kept for older command lines: a sync embeds by default").hideHelp()

export interface MeaningIssue {
  code: ErrorCode
  reason: string
  source: string
}

export interface MeaningAfterSync<T> {
  embeddings?: T
  issues: MeaningIssue[]
  missing: Missing[]
  next: NextStep[]
}

/**
 * A model not downloaded leaves the sync complete: running it again would not get the model, so a caller that runs
 * sync until it is complete would never stop. The answer names the download instead.
 */
export const modelMissing = (error: unknown): Pick<MeaningAfterSync<never>, "missing" | "next"> | undefined => {
  if (!isCliError(error) || error.details.reason !== "model.not-downloaded") return undefined
  const { model } = error.details
  return {
    missing: [{ field: "embeddings", why: error.message, step: "models.download" }],
    next: typeof model === "string" ? [nextStep("models.download", { args: { model } })] : [],
  }
}

/**
 * The embedding step a sync runs by default, after what it fetched is saved. Any other error of the step is an issue
 * on the sync's answer: what the sync saved stays answered. A cancel still ends it.
 */
export const embedAfterSync = async <T>(
  embed: () => Promise<T>,
  { source, signal }: { source: string; signal?: AbortSignal | undefined },
): Promise<MeaningAfterSync<T>> => {
  try {
    return { embeddings: await embed(), issues: [], missing: [], next: [] }
  } catch (error) {
    if (signal?.aborted || !isCliError(error)) throw error
    const missing = modelMissing(error)
    if (missing) return { issues: [], ...missing }
    const reason = error.details.reason
    return {
      issues: [{ code: error.code, reason: typeof reason === "string" ? reason : "sync.failed", source }],
      missing: [],
      next: [],
    }
  }
}

/** Why the same sync again: what the deadline left without a vector, counted when the store can count it. */
export const unembeddedWhy = (
  embeddings: { left: boolean; remaining?: number } | undefined,
  what: string,
): string | undefined =>
  embeddings?.left
    ? `${embeddings.remaining ?? "some"} ${what} have no vectors yet, so search may miss them by meaning; running ` +
      "sync again embeds the next ones"
    : undefined
