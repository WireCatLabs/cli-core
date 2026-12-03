import type { ConditionalKey } from "../cli/permission-keys.js"
import type { TrackerComment, TrackerIssue, TrackerMilestone } from "../domain/tracker.js"
import type { Level, PermissionKey } from "../sends/permissions.js"

export const TRACKER_WRITES = ["create", "update", "comment", "milestone"] as const
export type TrackerWrite = (typeof TRACKER_WRITES)[number]

/** An issue's fields in `TrackerIssue`'s names, each a reference by the tracker's own id; `null` clears one. */
export interface TrackerIssueFields {
  title?: string
  description?: string | null
  team?: string
  state?: string | null
  assignee?: string | null
  /** 0 is none, then 1 the most urgent, as `TrackerIssue` keeps it. */
  priority?: number | null
  /** Replaces the whole list. */
  labels?: string[]
  /** Adds to or takes from the list instead; never beside `labels`. */
  addLabels?: string[]
  removeLabels?: string[]
  project?: string | null
  milestone?: string | null
  /** `YYYY-MM-DD`. */
  dueDate?: string | null
  parent?: string | null
}

export type TrackerIssueDraft = TrackerIssueFields & { title: string }

export interface TrackerMilestoneDraft {
  name: string
  /** The project's id. */
  project: string
  description?: string
  /** `YYYY-MM-DD`. */
  targetDate?: string
}

export interface TrackerWriteOptions {
  /** Journaled before the call. */
  operationId: string
  /**
   * The keys the owner was asked about for this write, those at level `ask`: a writer over the `api` group does not
   * ask them again.
   */
  confirmed?: readonly PermissionKey[]
}

/**
 * Writes to one tracker account. Each answers the whole record as the tracker holds it after the write, which the store
 * saves as a sync would. None of them retries: a write whose answer was lost throws `outcome_unknown`.
 */
export interface TrackerWriter {
  readonly provider: string
  /**
   * What this tracker takes: `issues create`, `issues update`, `issues comments create` and `milestones create` are
   * mounted for these.
   */
  readonly writes: readonly TrackerWrite[]
  createIssue(draft: TrackerIssueDraft, options: TrackerWriteOptions): Promise<TrackerIssue>
  updateIssue(externalId: string, patch: TrackerIssueFields, options: TrackerWriteOptions): Promise<TrackerIssue>
  /** A comment on the issue by its tracker id; the body is the owner's text, sent as typed. */
  comment(issue: string, body: string, options: TrackerWriteOptions): Promise<TrackerComment>
  /** Only for a tracker whose `writes` name `milestone`. */
  createMilestone?(draft: TrackerMilestoneDraft, options: TrackerWriteOptions): Promise<TrackerMilestone>
}

/** Each write's key: its command path. */
export const TRACKER_WRITE_KEYS: Readonly<Record<TrackerWrite, PermissionKey>> = {
  create: "issues.create",
  update: "issues.update",
  comment: "issues.comments.create",
  milestone: "milestones.create",
}

/** Giving an issue to a tracker user other than the one the sign-in acts as, as `crm.assign-others` for a CRM. */
export const TRACKER_ASSIGN_OTHERS_KEY: PermissionKey = "issues.assign-others"

/** The keys the tracker writes check beyond their command paths, for a CLI's `commandPermissions({ extra })`. */
export const TRACKER_WRITE_EXTRA_KEYS: readonly PermissionKey[] = [TRACKER_ASSIGN_OTHERS_KEY]

/** Built in, and only ever tightening (WC-PERM-7): an issue is not given to somebody else until the owner allows it. */
export const TRACKER_WRITE_DEFAULTS: Readonly<Record<PermissionKey, Level>> = { [TRACKER_ASSIGN_OTHERS_KEY]: "deny" }

/**
 * Every key a tracker write command may check beyond its own path, for `commandPermissions({ alsoChecks })`, so its
 * `--dry-run` names each: `also` adds the CLI's own, such as the `api.*` key of the mutation it sends.
 */
export const trackerAlsoChecks =
  (also?: (write: TrackerWrite) => readonly PermissionKey[]) =>
  (path: readonly string[]): readonly (PermissionKey | ConditionalKey)[] => {
    const write = TRACKER_WRITES.find((one) => TRACKER_WRITE_KEYS[one] === path.join("."))
    if (write === undefined) return []
    const assign = { key: TRACKER_ASSIGN_OTHERS_KEY, when: "--assignee other than the sign-in's user" }
    return [...(write === "comment" || write === "milestone" ? [] : [assign]), ...(also?.(write) ?? [])]
  }
