import { type Predicate, type QueryRegistry, timezoneOf } from "@wirecat/cli-base/query"
import { nativeField, termField, timeBounds } from "../../cli/list-query.js"
import { dayIn } from "../../domain/moment.js"
import { STATE_TYPES, type StateType, type TrackerKind } from "../../domain/tracker.js"

/** How a tracker names one kind: `{ one: "repository", many: "repos" }`; `many` is the command word. */
export interface TrackerWords {
  one: string
  many: string
  /** `false`: the CLI lists these itself under `many`, as gthb's own `repos list` lists the chosen repositories. */
  list?: false
  /**
   * The query field the tracker's own users type, `repo` for GitHub's repositories: `issues list` takes it in place of
   * `team:` or `sprint:`, and still reads the family's word.
   */
  field?: string
  /** A value for the help's example, `"octo-org/app"`; quoted when it holds more than a word. */
  example?: string
}

const NAME = termField("name", "txt", "name:billing", { relation: "part of the name; a bare word is one too" })

const ARCHIVED = termField("archived", "enum", "archived:include", {
  values: ["include"],
  relation: "archived ones too; left out, only those not archived",
})

const PROJECT = termField("project", "kw", 'project:"Billing revamp"', {
  relation: "the project's name, a part only it has, or its id, as projects list shows it",
})

export const listQueryOf = (kind: TrackerKind): QueryRegistry => ({
  entity: `tracker_${kind}`,
  backend: "native",
  fields: [NAME, ARCHIVED, ...(kind === "milestone" ? [PROJECT] : [])],
})

export const COMMENTS_QUERY: QueryRegistry = { entity: "tracker_comment", backend: "native", fields: [ARCHIVED] }

/** The query field of a team or a sprint: the tracker's own word where it gave one. */
export const fieldOf = (kind: "team" | "sprint", words: Record<"team" | "sprint", TrackerWords>): string =>
  words[kind].field ?? kind

const exampleOf = (kind: "team" | "sprint", words: Record<"team" | "sprint", TrackerWords>, fallback: string) => {
  const value = words[kind].example ?? fallback
  return `${fieldOf(kind, words)}:${/^[\w.-]+$/.test(value) ? value : JSON.stringify(value)}`
}

/** `is:open` and `is:closed`, as GitHub and most trackers' search boxes take them, by the state's type. */
export const IS_TYPES: Record<string, readonly StateType[]> = {
  open: STATE_TYPES.filter((type) => !["completed", "canceled", "duplicate"].includes(type)),
  closed: ["completed", "canceled", "duplicate"],
}

/** The time fields of `issues list`, each read from the issue's own times as the tracker gave them. */
export const ISSUE_TIMES = ["created", "updated", "closed"] as const

const timeField = (name: string, example: string, relation: string) =>
  nativeField({ name, type: "time", operators: ["term", "range"], example, relation })

/** A tracker's own field word (`field: "milestone"`) must not hide a field the query already has. */
const distinct = <Field extends { name: string }>(fields: Field[]): Field[] => {
  const twice = fields.find((one, at) => fields.findIndex((other) => other.name === one.name) !== at)
  if (twice) throw new Error(`issues list query: the field ${twice.name} is named twice; pick another words field`)
  return fields
}

/** What `issues list` narrows by: each by its name or the tracker's id, as `issues show` and the lists name them. */
export const issuesQuery = (words: Record<"team" | "sprint", TrackerWords>, milestones: boolean) =>
  ({
    entity: "tracker_issue",
    backend: "native",
    fields: distinct([
      termField(fieldOf("team", words), "kw", exampleOf("team", words, "ENG"), {
        relation: `the ${words.team.one}'s name, key or id, as ${words.team.many} list shows it`,
      }),
      PROJECT,
      ...(milestones
        ? [
            termField("milestone", "kw", 'milestone:"Beta"', {
              relation: "the milestone's name or id, as milestones list shows it, or none",
            }),
          ]
        : []),
      termField("assignee", "kw", "assignee:none", {
        relation: "the user's name, handle, e-mail or id, as users list shows it, or none",
      }),
      nativeField({
        name: "due",
        type: "kw",
        operators: ["term", "phrase", "range"],
        example: "due:2026-12-04",
        relation: "the due day; due:[2026-12-01 TO 2026-12-05], due<=2026-12-05, or none",
      }),
      termField("state", "kw", 'state:"In Progress"', {
        relation: "the state's name or id, as states list shows it; with team:, that team's",
      }),
      termField("type", "enum", "type:started", {
        values: ["open", ...STATE_TYPES],
        relation: "open is every type before done; repeat for any of several",
      }),
      termField("is", "enum", "is:open", {
        values: Object.keys(IS_TYPES),
        relation: "open is every state before done, closed is done, canceled or a duplicate",
      }),
      termField("label", "kw", "label:Bug", { relation: "the label's name or id, as labels list shows it" }),
      termField(fieldOf("sprint", words), "kw", exampleOf("sprint", words, "12"), {
        relation: `the ${words.sprint.one}'s name, number or id, as ${words.sprint.many} list shows it, or none`,
      }),
      timeField("created", "created>=2026-11-01", "opened in this time"),
      timeField("updated", "updated>=7d", "last changed in this time"),
      timeField("closed", "closed:[2026-11-23 TO 2026-11-29]", "done or canceled in this time"),
      ARCHIVED,
    ]),
  }) satisfies QueryRegistry

const DONE = new Set<string>(["completed", "canceled", "duplicate"])

export const stateTypesOf = (typed: readonly string[]): StateType[] =>
  STATE_TYPES.filter((type) => typed.includes(type) || (typed.includes("open") && !DONE.has(type)))

/** `due:` as whole days, `null` for `due:none`; `a..b` is read too, as agents write it. */
export const dueOf = (term: Predicate | undefined): { from?: string; to?: string } | null | undefined => {
  if (!term) return undefined
  if (term.operator !== "range" && term.value.toLowerCase() === "none") return null
  const [from, to] = term.operator === "range" ? [] : term.value.split("..")
  const range: Predicate = from && to ? { ...term, operator: "range", value: from, upper: to } : term
  const zone = timezoneOf()
  const bounds = timeBounds(range, zone)
  return {
    ...(bounds.from === undefined ? {} : { from: dayIn(bounds.from, zone) }),
    ...(bounds.until === undefined ? {} : { to: dayIn(bounds.until, zone) }),
  }
}
