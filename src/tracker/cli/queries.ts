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

/** What `issues list` narrows by: each by its name or the tracker's id, as `issues show` and the lists name them. */
export const issuesQuery = (words: Record<"team" | "sprint", TrackerWords>, milestones: boolean) =>
  ({
    entity: "tracker_issue",
    backend: "native",
    fields: [
      termField("team", "kw", "team:ENG", {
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
      termField("label", "kw", "label:Bug", { relation: "the label's name or id, as labels list shows it" }),
      termField("sprint", "kw", "sprint:12", {
        relation: `the ${words.sprint.one}'s name, number or id, as ${words.sprint.many} list shows it, or none`,
      }),
      ARCHIVED,
    ],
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
