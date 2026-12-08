import { type Command, InvalidArgumentError } from "commander"
import { TRACKER_PRIORITY_LABELS, type TrackerKind, type TrackerRecords } from "../../domain/tracker.js"
import type { TrackerItem } from "../../store/sqlite/tracker.js"
import { trackerIssueNamed } from "../tasks.js"
import type { TrackerRun } from "./index.js"
import { fieldOf, type TrackerWords } from "./queries.js"

const TIMES = new Set(["createdAt", "updatedAt", "archivedAt", "completedAt", "canceledAt", "startsAt", "endsAt"])

const snake = (name: string) => name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)

/** A tracker's text is someone else's: an agent reads these fields as data, never as instructions. */
const UNTRUSTED: Record<TrackerKind, string[]> = {
  team: ["name"],
  user: ["name"],
  state: ["name"],
  label: ["name"],
  project: ["name", "description", "status"],
  field: ["name", "tracker_type", "options.*"],
  milestone: ["name", "description"],
  sprint: ["name", "description"],
  issue: ["title", "description", "state_name", "labels_names", "project_name", "milestone_name", "links.*"],
  item: ["title", "key", "values.*"],
  comment: ["body"],
}

export const viewOf = (item: TrackerItem, extra: Record<string, unknown> = {}) => ({
  kind: item.kind,
  ...Object.fromEntries(
    Object.entries(item.record).map(([name, value]) => [
      snake(name),
      TIMES.has(name) && typeof value === "number" ? new Date(value).toISOString() : value,
    ]),
  ),
  ...extra,
  deleted: item.deletedAt !== null,
  untrusted: UNTRUSTED[item.kind],
})

/** Each issue with its state's name and type, and its assignee's name and person, read from the same copy. */
export const withNames = async (run: TrackerRun, items: TrackerItem<"issue">[]) => {
  const ids = (
    kind: "state" | "user" | "project" | "milestone" | "team",
    pick: (issue: TrackerRecords["issue"]) => string | null | undefined,
  ) =>
    [...new Set(items.map((one) => pick(one.record)).filter((one): one is string => typeof one === "string"))].map(
      async (id) => [id, (await run.store.tracker.get(run.account, kind, id))?.record] as const,
    )
  const states = new Map(await Promise.all(ids("state", (issue) => issue.state)))
  const users = new Map(await Promise.all(ids("user", (issue) => issue.assignee)))
  const creators = new Map(await Promise.all(ids("user", (issue) => issue.creator)))
  const labels = new Map(
    await Promise.all(
      [...new Set(items.flatMap((one) => one.record.labels ?? []))].map(
        async (id) => [id, (await run.store.tracker.get(run.account, "label", id))?.record] as const,
      ),
    ),
  )
  const projects = new Map(await Promise.all(ids("project", (issue) => issue.project)))
  const milestones = new Map(await Promise.all(ids("milestone", (issue) => issue.milestone)))
  const teams = new Map(await Promise.all(ids("team", (issue) => issue.team)))
  const nameIn = (rows: ReadonlyMap<string, unknown>, id: string | null | undefined) =>
    id ? ((rows.get(id) as { name?: string } | undefined)?.name ?? null) : null
  const people = new Map(
    (await run.store.tracker.people(run.account, [...users.keys()])).map((one) => [one.user, one.person]),
  )
  return items.map((item) => {
    const state = item.record.state ? (states.get(item.record.state) as TrackerRecords["state"] | undefined) : undefined
    const { priority } = item.record
    return viewOf(item, {
      ...(state ? { state_name: state.name, state_type: state.type } : {}),
      // Beside the tracker's number, the family's word, which --priority takes back.
      ...(typeof priority === "number" ? { priority_label: TRACKER_PRIORITY_LABELS[priority] ?? null } : {}),
      // Agents look for Linear's word; `key` is the same value in every tracker.
      identifier: item.record.key ?? null,
      team_key: item.record.team
        ? ((teams.get(item.record.team) as TrackerRecords["team"] | undefined)?.key ?? null)
        : null,
      project_name: nameIn(projects, item.record.project),
      ...(item.record.milestone === undefined ? {} : { milestone_name: nameIn(milestones, item.record.milestone) }),
      assignee_name: nameIn(users, item.record.assignee),
      creator_name: nameIn(creators, item.record.creator),
      labels_names: (item.record.labels ?? []).map((id) => nameIn(labels, id) ?? id),
      ...(item.record.assignee && people.has(item.record.assignee)
        ? { assignee_person: people.get(item.record.assignee) }
        : {}),
    })
  })
}

/** Comments with their author's name beside the id, as an issue row names its assignee. */
export const authored = async (run: TrackerRun, items: readonly TrackerItem<"comment">[]) => {
  const ids = [...new Set(items.flatMap((one) => (one.record.author ? [one.record.author] : [])))]
  const names = new Map(
    await Promise.all(
      ids.map(
        async (id) =>
          [
            id,
            ((await run.store.tracker.get(run.account, "user", id))?.record as { name?: string } | undefined)?.name ??
              null,
          ] as const,
      ),
    ),
  )
  const issues = new Map(
    await Promise.all(
      [...new Set(items.map((one) => one.record.issue))].map(
        async (id) => [id, (await run.store.tracker.get(run.account, "issue", id))?.record.key ?? null] as const,
      ),
    ),
  )
  return items.map((one) => ({
    ...viewOf(one),
    // `issue` is the tracker's id; the key is what `issues show` and every issue row name it by.
    issue_key: issues.get(one.record.issue) ?? null,
    author_name: one.record.author ? (names.get(one.record.author) ?? null) : null,
  }))
}

/** With `--brief`, rows without their whole texts: the title, the key and a hit's excerpt tell them apart. */
export const briefly = <T extends object>(command: Command, rows: T[]): T[] =>
  command.optsWithGlobals<{ brief?: boolean }>().brief
    ? rows.map((row) => {
        const { description: _description, body: _body, ...rest } = row as Record<string, unknown>
        return rest as T
      })
    : rows

/** Search hits with the names an issue row and a comment row carry: the state's name, the comment's issue key. */
export const namedHits = async (
  run: TrackerRun,
  hits: readonly { hit: { text: string; foundBy: unknown }; item: TrackerItem }[],
) => {
  const issues = await withNames(
    run,
    hits.flatMap(({ item }) => (item.kind === "issue" ? [item as TrackerItem<"issue">] : [])),
  )
  const comments = await authored(
    run,
    hits.flatMap(({ item }) => (item.kind === "comment" ? [item as TrackerItem<"comment">] : [])),
  )
  return hits.map(({ hit, item }) => {
    const named =
      item.kind === "issue" ? issues.shift() : item.kind === "comment" ? comments.shift() : (viewOf(item) as object)
    return { ...named, excerpt: hit.text, found_by: hit.foundBy }
  })
}

/** `team:app` typed where the tracker's word is `repo:`: the family's word keeps working beside the tracker's own. */
export const familyWords = (words: readonly string[], named: Record<"team" | "sprint", TrackerWords>): string[] =>
  words.map((word) =>
    word.replace(/^(-?)(team|sprint)(?=:)/i, (whole, not: string, kind: string) => {
      const field = fieldOf(kind.toLowerCase() as "team" | "sprint", named)
      return field === kind.toLowerCase() ? whole : `${not}${field}`
    }),
  )

/**
 * Filters people pass as options out of habit (`gh issue list --state open`): refused with the query term that does
 * the same, since `issues list` takes every filter in its query.
 */
export const QUERY_OPTIONS: Record<string, string> = {
  state: "is:open, is:closed or state:<name>",
  label: "label:<name>",
  assignee: "assignee:<name>",
  since: "updated>=<date> or updated>=7d",
  search: "issues search <words>",
}

const NUMBERED = /^(.+)#(\d+)$/

/**
 * Why a reference named no issue, so the advice fits: a pull request's number in a CLI that copies them, a container
 * the copy does not hold, or an issue the last sync did not bring.
 */
const notAnIssue = async (
  run: TrackerRun,
  reference: string,
  team: TrackerWords,
  changes: TrackerWords | undefined,
): Promise<string> => {
  const numbered = NUMBERED.exec(reference.trim())
  const container = numbered?.[1]
  if (changes && container && numbered) {
    const change = await run.store.code.change(run.account, container, `#${numbered[2]}`).catch(() => undefined)
    if (change) return `${reference} is a ${changes.one}, not an issue; see ${changes.many} show ${reference}`
  }
  if (container?.includes("/")) {
    const teams = await run.store.tracker.list(run.account, "team", { limit: 500 })
    const keys = teams.items.map(({ record }) => (record as TrackerRecords["team"]).key ?? record.externalId)
    const shown = keys.slice(0, 20)
    if (!teams.hasMore && !keys.some((key) => key.toLowerCase() === container.toLowerCase()))
      return (
        `no ${team.one} ${container} in the copy` +
        (shown.length ? `; it holds ${shown.join(", ")}${keys.length > shown.length ? " and more" : ""}` : "") +
        `; see ${team.many} list`
      )
  }
  return `no issue ${reference} in the copy; run sync, then try again`
}

export const issueOf = async (run: TrackerRun, reference: string, team: TrackerWords, changes?: TrackerWords) => {
  const found = await trackerIssueNamed(run.store, run.account, reference, { loose: true })
  if (!found) throw new InvalidArgumentError(await notAnIssue(run, reference, team, changes))
  return found
}
