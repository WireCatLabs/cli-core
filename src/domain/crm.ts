import type { DealKind, DealRole, DealStatus, StageOutcome } from "./deals.js"

/**
 * What a CRM holds that the store copies: its deals and leads, and the contacts and companies on them.
 * @experimental
 */
export const CRM_KINDS = ["organization", "person", "deal", "lead"] as const
export type CrmKind = (typeof CRM_KINDS)[number]

/** One stage of a CRM pipeline, as the CRM orders and marks it. */
export interface CrmStage {
  /** Unique in its pipeline. */
  externalId: string
  name: string
  /** Any numbers; the store keeps the order they give. */
  position: number
  outcome: StageOutcome
  /** The CRM retired it: a deal may still stand there, and a close never moves one to it. */
  archived?: boolean
}

export interface CrmPipeline {
  /** Unique among the account's pipelines of its kind; a deal pipeline and a lead pipeline may share one. */
  externalId: string
  name: string
  stages: CrmStage[]
}

/** A deal or a lead as the CRM has it. Every reference is the CRM's own id; the store resolves them. */
export interface CrmItem {
  externalId: string
  title: string
  pipeline: string
  stage: string
  /**
   * Whether it is still open, won or lost, where the CRM keeps that on the item (Pipedrive's `status`); left out, the
   * stage's outcome says it.
   */
  status?: DealStatus | null
  /** A decimal string in `currency`; both or neither. */
  amount?: string | null
  /** ISO 4217. */
  currency?: string | null
  /** `YYYY-MM-DD`: when it is expected to close. */
  closeDate?: string | null
  /** `YYYY-MM-DD`: when it was won or lost. */
  closedDate?: string | null
  /** Why it was won or lost, as the CRM keeps it. */
  closedReason?: string | null
  /** A company's id. */
  organization?: string | null
  /**
   * A lead's own person and company, as the CRM keeps them on the item itself: a lead often has no contact or company
   * linked yet, and these are then all it says of who it is.
   */
  contactName?: string | null
  companyName?: string | null
  /**
   * A lead's own phones, as the CRM keeps them on the item. A lead that names no contact becomes a person of its own,
   * `<account>/lead/<id>`, named `contactName`, so a call from one of these numbers joins the lead's client.
   */
  contactPhones?: string[]
  /**
   * Contacts on it, by their id, the part each plays and whether the CRM marks one its main contact. Left out, the CRM
   * did not say who is on it, and the people stored stay.
   */
  people?: { externalId: string; role: DealRole; primary?: boolean }[]
  /** A lead's: the deal it became. */
  deal?: string | null
  /** Epoch milliseconds, as the CRM gives them; the stage history counts from these. */
  createdAt?: number | null
  updatedAt?: number | null
  /** The CRM's own page for it, http or https. */
  url?: string | null
  /** The CRM user it is assigned to, by the user's id: never a contact's. It makes that user's person its `owner`. */
  assignee?: string | null
  /**
   * What the CRM sends that has no column; never a secret. Its own fields' values are here by code as `CrmValue`,
   * which the deal's `provider_metadata` answers.
   */
  metadata?: Record<string, unknown>
}

/** One of the CRM's own fields' values: its label, and for a list field the option's label and `option_id`. */
export interface CrmValue {
  label: string | null
  value: unknown
  option_id?: string | string[]
}

/**
 * A CRM contact: it becomes an identity of the CRM's provider, `<account>/contact/<id>`, joined to a person by exact
 * email only. A CRM user, such as a deal's owner, is not a contact: its ids are another sequence (`<account>/user/<id>`).
 */
export interface CrmPerson {
  externalId: string
  name: string | null
  email?: string | null
  phone?: string | null
  /** Every phone and address the contact holds, `phone` and `email` first; left out, the stored ones stay. */
  phones?: string[]
  emails?: string[]
  /** The job title as the CRM writes it: kept beside the relationship, never a role. */
  position?: string | null
  /**
   * The companies the contact represents, by their id; each becomes `member-of` with role `contact`. Left out, the CRM
   * did not say, and the relationships stored stay.
   */
  organizations?: { externalId: string; primary?: boolean; sourceRole?: string | null }[]
  firstName?: string | null
  lastName?: string | null
  /** The CRM user the contact is assigned to: under `mine`, one assigned to a user in scope stays with no deal. */
  assignee?: string | null
  /**
   * What a live read (`CrmSource.list`, `get`) and a write answer give beside the copy's fields; the store keeps them
   * too, a field left out keeping its stored value. Times are epoch ms; `url` is the CRM's own page for it.
   */
  createdAt?: number | null
  updatedAt?: number | null
  url?: string | null
  /** The CRM's own fields' values by code; never a phone or e-mail of a foreign client. */
  metadata?: Record<string, CrmValue>
  /** A live read's kind of each phone and address, by the value: `WORK`, `MOB`, as the CRM names them. */
  contactTypes?: Record<string, string>
}

/**
 * A CRM company: it becomes an organization of its own. Its website and e-mails become the organization's identifiers,
 * so it joins the organization that holds one of them; a name alone never joins it (WC-DATA-6).
 */
export interface CrmOrganization {
  externalId: string
  name: string
  /** The CRM's own page for it, as on a deal; never read as the company's website. */
  url?: string | null
  /** The company's own website, http or https; its domain becomes the organization's `domain` identity. */
  website?: string | null
  /** One of the account's own companies, the owner's side of every deal, not a client. */
  own?: boolean
  /** The CRM's company type code; `crm.<provider>:<account>.company-types` says what one means, nothing by default. */
  type?: string | null
  /** The CRM's own fields' values by code; never a phone or e-mail of a foreign client. */
  metadata?: Record<string, CrmValue>
  phones?: string[]
  emails?: string[]
  /** A live read's kind of each phone and address, by the value, as on a contact. */
  contactTypes?: Record<string, string>
  /** A live read's contacts of the company, by their id. */
  people?: string[]
  /**
   * What a live read (`CrmSource.list`, `get`) and a write answer give beside the copy's fields; the store keeps them,
   * one left out keeping its stored value. `assignee` is the CRM user it is assigned to; times are epoch ms.
   */
  assignee?: string | null
  createdAt?: number | null
  updatedAt?: number | null
}

/**
 * A CRM user: someone of the owner's own company, such as a deal's owner. It becomes an identity of the CRM's provider,
 * `<account>/user/<id>`, joined to a person by exact email only, and `member-of` the own company as an `employee`
 * while it is active.
 */
export interface CrmUser {
  externalId: string
  name: string | null
  email?: string | null
  position?: string | null
  departments?: string[]
  active?: boolean
}

/** A department of the own company: a user reports to its head, a head to the head of the parent. @experimental */
export interface CrmDepartment {
  externalId: string
  name: string
  parent?: string | null
  head?: string | null
}

/** One of a CRM account's own fields on a kind: what the code a row's `metadata` is keyed by means. */
export interface CrmField {
  /** The CRM's key for it, unique in its kind. */
  code: string
  /** Its title in the CRM; null when the CRM gives none. */
  label: string | null
  /** The CRM's own word for its type, such as `string` or `enumeration`. */
  type: string
  multiple: boolean
  /** Whether the CRM can filter a list by it. */
  filterable: boolean
  /** A list field's options in the CRM's order; absent on any other field. */
  options?: { id: string; label: string }[]
  /**
   * The field holds phones or e-mails: a foreign record's value is stripped. amoCRM sets it for a
   * `multitext` field whose `field_code` is `PHONE` or `EMAIL`, Bitrix24 for its phone and e-mail field types.
   */
  holds?: "phone" | "email"
}

export interface CrmRecords {
  deal: CrmItem
  lead: CrmItem
  person: CrmPerson
  organization: CrmOrganization
}

/**
 * What a CRM activity is: a call, an e-mail, a meeting, a to-do, a task of the CRM's task tracker, or a comment.
 * @experimental
 */
export const CRM_ACTIVITY_KINDS = ["call", "email", "meeting", "todo", "task", "comment", "other"] as const
export type CrmActivityKind = (typeof CRM_ACTIVITY_KINDS)[number]

/**
 * An activity on the CRM's deals, leads, contacts and companies, as the CRM has it. `externalId` is unique among the
 * account's activities of every kind (a source with separate lists prefixes them). Contact data the CRM keeps on it,
 * such as a call's phone number, is never part of it: it would bypass the limits on reading clients' contacts.
 */
export interface CrmActivity {
  externalId: string
  kind: CrmActivityKind
  subject: string
  /** The text: an e-mail's body, a comment, a task's description; `null` when it has none. */
  body?: string | null
  /** Epoch milliseconds. */
  dueAt?: number | null
  done: boolean
  /** The CRM user responsible for it, by the CRM's id. */
  assignee?: string | null
  createdAt: number
  updatedAt: number
  /** The deals, leads, contacts and companies it is on, by the CRM's ids; one on none the copy holds is not stored. */
  on: { kind: CrmKind; externalId: string }[]
}

/**
 * The account's scope settings: `also` are the users whose deals `mine` copies, in place of the sign-in's own.
 * @experimental
 */
export type CrmScopeSetting = { mode: "all" } | { mode: "mine"; also: readonly string[]; explicit: boolean }

/**
 * Which deals and leads a sync copies: all, or those with no assignee or assigned to one of `also`, or to the
 * sign-in's own user (`self`) when `also` is empty: a chosen list leaves `self` out unless it names it. Companies and
 * contacts are what the source lists; under `mine`, a contact no kept deal, lead or company names, and not assigned
 * to a user in scope, is removed after a sync that narrowed the copy or listed it again. Ids are normalised
 * (`normalCrmUserId`).
 * @experimental
 */
export type CrmScope = { mode: "all" } | { mode: "mine"; self: string; also: readonly string[] }

/** A CRM's user id as `unassigned` takes it: digits, as every CRM core syncs numbers its users. @experimental */
export const isCrmUserId = (id: string): boolean => /^\d{1,20}$/.test(id)

/** One spelling per user id, so `015`, ` 15` and `15` are one user wherever they come from. @experimental */
export const normalCrmUserId = (id: string): string => {
  const text = id.trim()
  return /^\d+$/.test(text) ? text.replace(/^0+(?=\d)/, "") : text
}

/** @experimental */
export const isItemKind = (kind: CrmKind): kind is DealKind => kind === "deal" || kind === "lead"

/**
 * One entry of a deal or lead into a stage, as the CRM's own history recorded it: also a stage passed between two
 * syncs, which the copy never stood in. A row's first stage is no entry.
 */
export interface CrmStageEntry {
  /** The history row's id in the CRM, ascending within a kind: the next read goes on after the last one. */
  externalId: string
  kind: DealKind
  /** The deal's or lead's own id. */
  item: string
  pipeline: string
  stage: string
  /** When it entered the stage, epoch ms. */
  at: number
}
