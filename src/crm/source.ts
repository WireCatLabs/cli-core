import type { BudgetStop } from "../background/budget.js"
import type {
  CrmActivity,
  CrmDepartment,
  CrmField,
  CrmKind,
  CrmPipeline,
  CrmRecords,
  CrmScope,
  CrmStageEntry,
  CrmUser,
} from "../domain/crm.js"
import type { DealKind } from "../domain/deals.js"

/** The kinds a CRM is read live for, by `list` and `get`. */
export type CrmLiveKind = "person" | "organization"

export interface CrmSourceTraits {
  /** What this CRM has: one without leads leaves `lead` out. Contacts and companies come before the items on them. */
  kinds: readonly CrmKind[]
  /**
   * `changes()` names what was deleted in `removed`, so the engine never lists every id to find them. A CRM that
   * only lists what exists leaves this false and gives `ids()`.
   */
  removedInChanges: boolean
}

export interface CrmPage<T> {
  items: T[]
  /** Ids the CRM says it deleted since the cursor; never one that only left a filter. */
  removed?: string[]
  /** More pages in this round, read from `nextCursor`. */
  hasMore: boolean
  nextCursor?: string
  /** On the last page: the cursor the next run reads changes after; `null` when the CRM keeps none. */
  cursor?: string | null
  /**
   * On the last page of activities: the round listed every one the CRM holds, whatever `since` asked (Attio's notes
   * take no time filter), so one stored that it did not list was deleted.
   */
  listedAll?: boolean
}

/** `reset`: the cursor is dead, and the CRM must be listed in full again. */
export type CrmChanges<T> = CrmPage<T> | { reset: true }

export interface CrmIdPage {
  items: string[]
  hasMore: boolean
  nextCursor?: string
}

/**
 * What a CRM account did not report in the last sync, so an answer can name it: a kind it has not, users or departments
 * it does not list, a list the sign-in's scope refused (`code`, and the `scope` the adapter named), or a part a source
 * said it could not read.
 */
export interface CrmGap {
  kind: CrmKind | "users" | "departments" | "activities"
  reason: "not-listed" | "refused" | "partial"
  code?: string
  scope?: string
  message: string
}

/** One condition of a live list, in the shared output's field names (`assigned_to`, `created_at`) or a custom code. */
export interface CrmCondition {
  field: string
  op: "=" | "!=" | ">" | ">=" | "<" | "<=" | "in"
  value: string | number | (string | number)[]
}

/** A live list of contacts or companies, as `people list` and `organizations list` ask the CRM. */
export interface CrmLiveQuery {
  /** AND-ed; times are epoch ms, ids and option ids strings, numbers numbers (`conditionsOf`). */
  conditions: CrmCondition[]
  /** The free words and `name:` terms, stars taken off: a CRM's own search by name. */
  text?: string
  /** Rows on the page. */
  limit: number
  /**
   * The page number from 1; absent is the first. A CRM that pages by offset turns it into one with `crmWindowOf`;
   * one that pages by number passes it on.
   */
  page?: number
}

/**
 * Thrown by `CrmCallContext.spend` when the budget is spent; the engine turns it into a `partial` stop. A source that
 * reads one record at a time may catch it to hand back what it read before the stop.
 */
export class CrmBudgetSpent extends Error {
  constructor(readonly why: BudgetStop) {
    super(`the run's budget is spent: ${why}`)
  }
}

/** What the engine hands every source call; a source that ignores it works as before. */
export interface CrmCallContext {
  /**
   * Takes one request from the run's budget, for each request beyond the one the engine takes before the call (a
   * source that pages internally). Throws once the budget is spent: the run stops there as `partial`.
   */
  spend(): void
  /** Says what the call could not read without failing it, such as e-mails a missing scope hides. */
  gap(gap: { kind: CrmGap["kind"]; message: string; scope?: string }): void
  /**
   * Which deals and leads the engine keeps; absent, every one. The engine applies it to what a source lists, so a
   * source may also filter by it to read less, and must still list every assignee's changes.
   */
  scope?: CrmScope
}

/** The record a file hangs on. */
export interface CrmFileOwner {
  kind: CrmKind
  /** The CRM's id of the record. */
  id: string
}

/** Where on its record a file hangs: the record's own files, a file field, a generated document, an activity, a comment. */
export const CRM_FILE_SOURCES = ["record", "field", "document", "activity", "comment"] as const
export type CrmFileSourceKind = (typeof CRM_FILE_SOURCES)[number]

/** One file of a CRM record as the CRM lists it. Never a link: its bytes come through `open`. */
export interface CrmFile {
  /** `<owner kind>:<owner id>:<source kind>:<provider id>` (`crmFileId`): opaque, never a link. */
  id: string
  name: string
  /** Bytes, when the CRM says. */
  size: number | null
  mime: string | null
  /** Epoch ms. */
  created: number | null
  owner: CrmFileOwner
  source: CrmFileSourceKind
}

/** A listed file with its download: each `open` asks the CRM for a fresh link, kept inside the adapter. */
export interface CrmOpenableFile extends CrmFile {
  open(signal?: AbortSignal): Promise<ReadableStream<Uint8Array>>
}

export interface CrmFiles {
  /** The owner record's assignee, the CRM user's id, as `self()` names users; what the day's limit is checked by. */
  assignee: string | null
  files: CrmOpenableFile[]
}

/** One CRM account, as an adapter reads it. The engine never sees a provider word. */
export interface CrmSource {
  /** The registry name: `bitrix24`, `pipedrive`, `hubspot`, `amocrm`. */
  readonly provider: string
  readonly traits: CrmSourceTraits
  /**
   * The sign-in's own user id in the CRM, what a `mine` scope keeps while `unassigned` is empty. A source with it fills
   * every deal's and lead's `assignee`, since `mine` keeps one without as nobody's; a source without it is copied
   * whole. One account's copy belongs to one user: another sign-in's user is refused.
   */
  self?(): string | Promise<string>
  /**
   * The CRM user behind the sign-in, for a source without `self`, such as Attio's token's workspace member: a sync
   * links that user to the owner (`owner-link`) and copies as before, whatever the scope. Asked once per sync, after
   * the users, and only while `owner-link` is on; a failure is a gap, not a failed sync.
   */
  signedInUser?(context?: CrmCallContext): Promise<string | undefined>
  /**
   * Which of the `unassigned` users this sign-in may choose, asked at every sync under `mine`; absent, all
   * of them. The engine copies no deal or lead of a user left out, and names them with `message`, the CRM's reason.
   */
  unassigned?(users: readonly string[]): Promise<{ kept: string[]; message?: string }>
  /** One kind's pipelines with their stages; a CRM whose leads have no pipelines answers one of its own making. */
  pipelines(kind: DealKind, context?: CrmCallContext): Promise<CrmPipeline[]>
  /**
   * What changed since `cursor`, a page at a time; `cursor: null` lists everything. A CRM without a change feed
   * reads by its own modified time, with an overlap, and gives that time back as the cursor.
   */
  changes<K extends CrmKind>(
    kind: K,
    cursor: string | null,
    page?: string,
    context?: CrmCallContext,
  ): Promise<CrmChanges<CrmRecords[K]>>
  /**
   * The CRM's own fields on one kind, in its order: what the codes in a row's `metadata` mean. Read every sync; a CRM
   * without custom fields leaves it out, and one that has none on a kind answers `[]`.
   */
  fields?(kind: CrmKind, context?: CrmCallContext): Promise<CrmField[]>
  /** Every id the CRM holds of the kind, a page at a time: how deletions are found when `removedInChanges` is false. */
  ids?(kind: CrmKind, page?: string, context?: CrmCallContext): Promise<CrmIdPage>
  /** Every user of the account, active or not; a CRM that cannot list them leaves it out, and its users stay. */
  users?(context?: CrmCallContext): Promise<CrmUser[]>
  /**
   * Contacts or companies read live from the CRM, newest first: the copy holds only the owner's own, so
   * `people list` finds another client here. Each record carries its custom values in `metadata` (`crmValuesOf`).
   */
  list?<K extends CrmLiveKind>(kind: K, query: CrmLiveQuery, context?: CrmCallContext): Promise<CrmPage<CrmRecords[K]>>
  /** One contact or company by the CRM's id, read live; null when the CRM has none or the sign-in cannot see it. */
  get?<K extends CrmLiveKind>(kind: K, id: string, context?: CrmCallContext): Promise<CrmRecords[K] | null>
  /**
   * Whether the sign-in is the CRM's administrator. With it, anyone else sees the phones and e-mails only of their own
   * clients and at most `DAILY_FOREIGN_CONTACTS` other contacts or companies a day (`foreignContacts`);
   * left out, the rule does not apply.
   */
  isAdmin?(): Promise<boolean>
  /** Which of these contacts or companies are the sign-in's own clients: on a deal or lead assigned to its user. */
  ownClients?(kind: CrmLiveKind, ids: readonly string[]): Promise<Set<string>>
  /** Every department; left out, reporting lines are unknown and none stored is withdrawn. */
  departments?(context?: CrmCallContext): Promise<CrmDepartment[]>
  /**
   * Activities and tasks on deals and leads changed after `since` (epoch ms), a page at a time; the last page's `cursor`
   * is the time the next sync reads after. Read only when the account's `activities` setting is on; a CRM without
   * them leaves it out. A list the sign-in may not read is a `gap`, and the others are still read.
   */
  activities?(since: number, page?: string, context?: CrmCallContext): Promise<CrmPage<CrmActivity>>
  /**
   * The kind's entries into a stage that the CRM's own history recorded, oldest first, a page at a time: after the
   * entry `after` (its `externalId`), or from `since` (epoch ms) without it; the last page's `cursor` is the last entry
   * read, or `after` when none came. Read on every sync, 90 days back at first: the funnel and the changes count each
   * stage entered, one passed between two syncs too, and stage tasks open on them. An entry on a deal outside the copy
   * is kept and counts once the deal arrives.
   */
  stageHistory?(
    kind: DealKind,
    since: number,
    after?: string,
    context?: CrmCallContext,
  ): Promise<CrmPage<CrmStageEntry>>
  /**
   * One record's files, read live, with the record's assignee. A link to a file never leaves the adapter: not in a
   * record, an error or an answer. A kind of file the sign-in may not read is a `context.gap` naming the scope; the
   * others are still listed. Null when the CRM has no such record or the sign-in cannot see it.
   */
  files?(owner: CrmFileOwner, context?: CrmCallContext): Promise<CrmFiles | null>
  /**
   * The records the CRM holds under one phone number, read live: facts only, never a choice. The recordings rule's
   * `deliver: crm` picks among them in cli-core (`chosenRecord`), so every CRM is chosen from alike. A lead the CRM
   * converted also brings the deal and contact it became, which the number need not be on. `also`, such as the record
   * a call is bound to, is answered too when it exists.
   */
  findByPhone?(phone: string, context?: CrmCallContext, also?: CrmRecordRef): Promise<CrmCandidate[]>
}

/**
 * Where a lead or deal stands, as the choice of the record a note goes on needs it. `closed`: won, lost or converted,
 * whatever the CRM calls it. Null for a contact or company.
 */
export type CrmCandidateStatus = "open" | "closed"

/** A lead, deal or contact by the CRM's id. */
export interface CrmRecordRef {
  kind: "lead" | "deal" | "person"
  externalId: string
}

/** One record a phone number belongs to. */
export interface CrmCandidate {
  kind: "lead" | "deal" | "person" | "organization"
  externalId: string
  /** Epoch ms; null when the CRM did not say. */
  createdAt: number | null
  /** Epoch ms of the record's last change; absent or null when the CRM did not say. */
  updatedAt?: number | null
  status: CrmCandidateStatus | null
}
