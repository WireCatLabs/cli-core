import type { CodeChange } from "../domain/code.js"
import type { Level, PermissionKey } from "../sends/permissions.js"
import type { ProfileWrites } from "../sends/profile-writes.js"

/** A comment on a change's conversation, a reply in a review thread, and a change's state, labels and assignees. */
export const CODE_WRITES = ["comment", "reply", "update"] as const
export type CodeWrite = (typeof CODE_WRITES)[number]

/** A change as the copy holds it, for the writer: ids are the provider's own. */
export interface CodeWriteTarget {
  /** The repository's external id. */
  repository: string
  /** The repository as people name it: `octo-org/app`. */
  repositoryName: string
  /** The change's external id. */
  change: string
  number: number
  status: CodeChange["status"]
}

/**
 * What `<many> update` changes; each list holds names as the host shows them (a label's name, a user's login). Adding
 * and taking away keep everything else on the change.
 */
export interface CodeChangeFields {
  status?: "open" | "closed"
  addLabels?: readonly string[]
  removeLabels?: readonly string[]
  addAssignees?: readonly string[]
  removeAssignees?: readonly string[]
}

export interface CodeWriteOptions {
  /** Journaled before the call. */
  operationId: string
  /** The keys the owner was asked about for this write: a writer over the `api` group does not ask them again. */
  confirmed?: readonly PermissionKey[]
}

/** The host's answer, as much as the command prints; the copy has it after the next sync. */
export interface CodeWritten {
  url: string | null
  /** A comment's or a reply's id on the host, as `<many> show` prints it. */
  comment?: { externalId: string; body: string; inReplyTo?: string }
  /** The change after an update, as the host answered it. */
  change?: { status: CodeChange["status"]; labels: string[]; assignees: string[] }
}

/**
 * Writes to one code host account. None retries: a write whose answer was lost throws `outcome_unknown`. A writer
 * refuses before any request what the host would refuse, and fails with `sent: true` when the host made the write in
 * part (it dropped a label it had no right to set).
 */
export interface CodeWriter {
  readonly provider: string
  /** What this host takes: a command is mounted for each. */
  readonly writes: readonly CodeWrite[]
  /** A comment on the change's conversation; the body is the owner's text, sent as typed. */
  comment(target: CodeWriteTarget, body: string, options: CodeWriteOptions): Promise<CodeWritten>
  /** A reply in the thread a review comment on a line starts: `comment` is that first comment's external id. */
  reply(target: CodeWriteTarget, comment: string, body: string, options: CodeWriteOptions): Promise<CodeWritten>
  updateChange(target: CodeWriteTarget, fields: CodeChangeFields, options: CodeWriteOptions): Promise<CodeWritten>
}

/** What a CLI hands the code writes for one profile. */
export interface CodeWrites extends ProfileWrites {
  writer: CodeWriter
}

/** Each write's key: its command path under the CLI's word for a change (`pulls.comments.create`). */
export const codeWriteKeys = (many: string): Readonly<Record<CodeWrite, PermissionKey>> => ({
  comment: `${many}.comments.create`,
  reply: `${many}.comments.reply`,
  update: `${many}.update`,
})

/**
 * Built in, and only ever tightening (WC-PERM-7): each write notifies the people on the change, so it is `deny` until
 * the owner turns its own key on (WC-PERM-22).
 */
export const codeWriteDefaults = (many: string): Readonly<Record<PermissionKey, Level>> =>
  Object.fromEntries(Object.values(codeWriteKeys(many)).map((key) => [key, "deny" as const]))
