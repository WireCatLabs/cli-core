import type { Command } from "commander"

/** What a write would do once its references are found, for its `--dry-run`. */
export interface PreviewPlan {
  /** Each field that would change, from the value the copy holds to the new one. */
  changes: { field: string; from?: unknown; to: unknown }[]
  /** The target as it was found: an issue's key and title. */
  target?: Record<string, unknown>
  /** Keys this very write checks whose level refuses it. */
  refusedBy?: readonly string[]
  /** Finding a reference read the service. */
  serviceContacted?: boolean
}

type Planner = (command: Command) => Promise<PreviewPlan | undefined>

const planners = new WeakMap<Command, Planner>()

/**
 * Has a write's `--dry-run` find what it names, so a wrong id or name fails there with the error the write would give.
 * The planner only reads.
 */
export const plansPreview = (command: Command, planner: Planner): Command => {
  planners.set(command, planner)
  return command
}

/** The preview with the command's plan, when it has one. */
export const withPlan = async <T extends { validation: object; effects: object }>(
  command: Command,
  preview: T,
): Promise<T> => {
  const planner = planners.get(command)
  const planned = await planner?.(command)
  if (!planned) return preview
  const { serviceContacted = false, ...plan } = planned
  return {
    ...preview,
    validation: { ...preview.validation, targets: "resolved" },
    effects: { ...preview.effects, serviceContacted },
    plan,
  }
}
