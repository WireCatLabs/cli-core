/**
 * What an issue tracker holds that the store copies (Linear, and any tracker after it): its teams, users, workflow
 * states, labels, projects with their fields and milestones, sprints, issues, the items that place an issue in a
 * project, and the comments on issues. Teams, users, states and labels come before the projects, sprints and issues
 * that name them; a project's fields come before its items.
 */
export const TRACKER_KINDS = [
  "team",
  "user",
  "state",
  "label",
  "project",
  "field",
  "milestone",
  "sprint",
  "issue",
  "item",
  "comment",
] as const
export type TrackerKind = (typeof TRACKER_KINDS)[number]

/**
 * Where an issue in a state stands in its work, whatever the team named the state. `duplicate` is closed as
 * `canceled` is, kept apart because Linear and GitHub both name it and a list may want those alone.
 */
export const STATE_TYPES = ["triage", "backlog", "unstarted", "started", "completed", "canceled", "duplicate"] as const
export type StateType = (typeof STATE_TYPES)[number]

/** A tracker's 0–4 priority as the family's label: 0 is none, the tracker's 1 urgent is critical. */
export const TRACKER_PRIORITY_LABELS = [null, "critical", "high", "medium", "low"] as const

/**
 * Every record has the tracker's id. A field left out means the tracker did not say, and the store keeps what it
 * held; `null` means the tracker said there is none. Times are epoch milliseconds.
 */
interface TrackerRecord {
  externalId: string
  createdAt?: number | null
  updatedAt?: number | null
  /** The tracker archived it: it still exists, and a read that asks for archived rows lists it. */
  archivedAt?: number | null
  /**
   * The tracker still lists it but it is deleted, as an issue in Linear's trash: the copy treats it as gone. Archived
   * alone is not deleted.
   */
  deleted?: boolean | null
}

export interface TrackerTeam extends TrackerRecord {
  name: string
  /** The short key an issue's key starts with: `ENG`. */
  key?: string | null
}

export interface TrackerUser extends TrackerRecord {
  name: string
  /** The short name people write after an @: `ada`. */
  handle?: string | null
  /** How the store joins the user to a person it already knows: by this exact address. */
  email?: string | null
  active?: boolean | null
}

export interface TrackerState extends TrackerRecord {
  name: string
  type: StateType
  team?: string | null
  /** Any numbers; the order they give is the board's. */
  position?: number | null
}

export interface TrackerLabel extends TrackerRecord {
  name: string
  team?: string | null
}

export interface TrackerProject extends TrackerRecord {
  name: string
  description?: string | null
  /** The tracker's own word for where the project stands: `planned`, `started`. */
  status?: string | null
  /** A user's id. */
  lead?: string | null
  teams?: string[]
  /** `YYYY-MM-DD`. */
  targetDate?: string | null
  url?: string | null
  /** The tracker's short id in the project's URL. */
  slug?: string | null
}

/** What a project field holds: GitHub's Projects field types, the five a person sets by hand first. */
export const TRACKER_FIELD_TYPES = ["text", "number", "date", "single_select", "iteration", "other"] as const
export type TrackerFieldType = (typeof TRACKER_FIELD_TYPES)[number]

/** One choice of a single-select field, or one iteration of an iteration field. */
export interface TrackerFieldOption {
  /** The tracker's id, which an item's value names. */
  id: string
  name: string
  /** An iteration's first day, `YYYY-MM-DD`. */
  startsOn?: string | null
  /** An iteration's length in days. */
  days?: number | null
}

/**
 * A column a project keeps for each of its items, beside the issue's own fields: GitHub Projects' Status, Priority,
 * Estimate, Sprint. `other` is a field the tracker fills itself (its title, assignees, labels, linked pull requests).
 */
export interface TrackerField extends TrackerRecord {
  name: string
  /** The project's id. */
  project: string
  type: TrackerFieldType
  /** The tracker's own name for the type (`single_select`, `assignees`), for a field of type `other`. */
  trackerType?: string | null
  /** A single-select field's choices, an iteration field's iterations; none for the other types. */
  options?: TrackerFieldOption[]
}

/**
 * One issue, pull request or draft placed in one project, with the project's field values for it. An issue in two
 * projects is two items. `values` holds one entry per field the item has a value in, by the field's id: the text,
 * the number, the day (`YYYY-MM-DD`), or the option's id for a single-select or iteration field.
 */
export interface TrackerProjectItem extends TrackerRecord {
  /** The project's id. */
  project: string
  /** What it shows: the issue's or pull request's title, or a draft's own. */
  title: string
  /** `issue`, `pull_request` or `draft`, in the tracker's words lower-cased when it has others. */
  contentType: string
  /** The issue's id in the copy, when the item is an issue the copy holds. */
  issue?: string | null
  /** The issue's or pull request's readable key (`octo-org/app#12`), when the tracker gives one. */
  key?: string | null
  url?: string | null
  /** A list given replaces the stored one. */
  values?: Record<string, string | number>
}

/** A step inside one project, as Linear's project milestones. GitHub's milestones are sprints. */
export interface TrackerMilestone extends TrackerRecord {
  name: string
  description?: string | null
  /** The project's id. */
  project?: string | null
  /** `YYYY-MM-DD`. */
  targetDate?: string | null
}

/** A time-boxed run of a team's work: a Linear cycle, a Jira sprint. */
export interface TrackerSprint extends TrackerRecord {
  /** Linear leaves most cycles unnamed: then the title is `Sprint <number>`. */
  name: string
  number?: number | null
  description?: string | null
  team?: string | null
  startsAt?: number | null
  endsAt?: number | null
  completedAt?: number | null
}

/**
 * A link the tracker keeps on an issue: a pull request, a commit, a document (Linear's attachments). All of it is the
 * provider's text, written by anyone who can edit the issue or name the linked thing.
 */
export interface TrackerLink {
  url: string
  /** As the provider shows it: a pull request's own title. */
  title?: string | null
  /** Where the link came from, in the provider's words (`github`); `null` for a plain URL. */
  source?: string | null
  /** The provider's other fields about the link, as it sent them; not searched. */
  metadata?: Record<string, unknown> | null
}

export interface TrackerIssue extends TrackerRecord {
  title: string
  /** The readable key people say: `ENG-12`. */
  key?: string | null
  description?: string | null
  state?: string | null
  team?: string | null
  project?: string | null
  milestone?: string | null
  sprint?: string | null
  /** Users' ids. */
  assignee?: string | null
  creator?: string | null
  labels?: string[]
  /** The issue this one is a part of. */
  parent?: string | null
  /** 0 is none, then 1 the most urgent: Linear's scale, which a tracker with another one maps onto. */
  priority?: number | null
  /** `YYYY-MM-DD`. */
  dueDate?: string | null
  completedAt?: number | null
  canceledAt?: number | null
  url?: string | null
  /** A list given replaces the stored one; an empty list clears it. */
  links?: TrackerLink[]
}

export interface TrackerComment extends TrackerRecord {
  issue: string
  body: string
  /** A user's id; none when an integration wrote it. */
  author?: string | null
  url?: string | null
}

export interface TrackerRecords {
  team: TrackerTeam
  user: TrackerUser
  state: TrackerState
  label: TrackerLabel
  project: TrackerProject
  field: TrackerField
  milestone: TrackerMilestone
  sprint: TrackerSprint
  issue: TrackerIssue
  item: TrackerProjectItem
  comment: TrackerComment
}

/** The record's title in lists and search: an issue's title, a comment's start, anything else's name. */
export const trackerTitleOf = <K extends TrackerKind>(kind: K, record: TrackerRecords[K]): string =>
  kind === "issue" || kind === "item"
    ? (record as TrackerIssue | TrackerProjectItem).title
    : kind === "comment"
      ? (record as TrackerComment).body.split("\n")[0]?.slice(0, 120) || "(comment)"
      : kind === "sprint" && !(record as TrackerSprint).name
        ? `Sprint ${(record as TrackerSprint).number ?? ""}`.trim()
        : (record as { name: string }).name

/** The record's text that search reads beside its title: a description or a comment's body. */
export const trackerBodyOf = <K extends TrackerKind>(kind: K, record: TrackerRecords[K]): string | null | undefined =>
  kind === "comment"
    ? (record as TrackerComment).body
    : kind === "issue" || kind === "project"
      ? (record as TrackerIssue | TrackerProject).description
      : null

/**
 * The record its row hangs under: a comment's issue, a milestone's, a field's or an item's project, a state's, a
 * label's or a sprint's team.
 */
export const trackerParentOf = <K extends TrackerKind>(
  kind: K,
  record: TrackerRecords[K],
): string | null | undefined =>
  kind === "comment"
    ? (record as TrackerComment).issue
    : kind === "state" || kind === "label" || kind === "sprint"
      ? (record as TrackerState).team
      : kind === "issue"
        ? (record as TrackerIssue).team
        : kind === "milestone" || kind === "field" || kind === "item"
          ? (record as TrackerMilestone | TrackerField | TrackerProjectItem).project
          : null
