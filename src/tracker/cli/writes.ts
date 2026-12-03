import { CliError } from "@wirecat/cli-base"
import { annotate } from "@wirecat/cli-base/commands"
import { timezoneOf } from "@wirecat/cli-base/query"
import type { Command } from "commander"
import type * as v from "valibot"
import { answerEntity } from "../../cli/answer-entity.js"
import { REMOTE_WRITE } from "../../cli/effects.js"
import { type Body, itemOf } from "../../cli/envelope.js"
import { terminalAsker } from "../../cli/messenger/ask.js"
import { markRenamedPermissionKeys } from "../../cli/permission-keys.js"
import { type PreviewPlan, plansPreview } from "../../cli/preview-plan.js"
import { dayIn, readMoment } from "../../domain/moment.js"
import { levelFor, type PermissionKey } from "../../sends/permissions.js"
import type { TrackerItem } from "../../store/sqlite/tracker.js"
import type { TrackerSource } from "../source.js"
import { TRACKER_WRITE_DEFAULTS, TRACKER_WRITE_KEYS, type TrackerWrite } from "../writer.js"
import {
  commentTrackerIssue,
  createTrackerIssue,
  createTrackerMilestone,
  draftTrackerIssue,
  draftTrackerMilestone,
  type TrackerIssueInput,
  type TrackerWriteContext,
  type TrackerWrites,
  trackerIssueOf,
  updateTrackerIssue,
} from "../writes.js"

/** What the writes need of the open profile: the shared `TrackerRun` and its writes, built for the command run. */
interface WriteRun {
  account: TrackerWriteContext["account"]
  store: TrackerWriteContext["store"]
  writes?: (command: Command) => TrackerWrites
  source?: TrackerWriteContext["source"]
}

export interface TrackerWriteCommandOptions<R extends WriteRun> {
  writes: readonly TrackerWrite[]
  /** The `issues comments` group, and `milestones` for a tracker that has them. */
  comments: Command
  milestones?: Command
  within: (command: Command, readOnly: boolean, work: (run: R) => Promise<Body>) => Promise<void>
  planned: <T>(command: Command, work: (run: R) => Promise<T>) => Promise<T | undefined>
  example: (command: Command, ...lines: string[]) => Command
  /** An issue or comment as the read commands show it, with its `untrusted` fields. */
  view: (run: R, item: TrackerItem) => Promise<Record<string, unknown> & { untrusted: string[] }>
  answer: v.GenericSchema
  now: () => number
}

const collect = (value: string, previous: string[] = []) => [...previous, value]

type Typed = Omit<TrackerIssueInput, "labels" | "addLabels" | "removeLabels" | "state" | "dueDate"> & {
  label?: string[]
  addLabel?: string[]
  removeLabel?: string[]
  status?: string
  due?: string
}

/** `--due` as the tracker's day; empty clears it. */
const dueDay = (typed: string): string => {
  if (typed.trim() === "") return ""
  const read = readMoment(typed, "--due", { direction: 1 })
  if (!read) throw new CliError("validation_error", `--due: "${typed}" is not a day, such as 2026-12-10, today or 3d`)
  return dayIn(read.time, timezoneOf())
}

const inputOf = ({ label, addLabel, removeLabel, status, due, ...rest }: Typed): TrackerIssueInput => ({
  ...(addLabel?.length ? { addLabels: addLabel } : {}),
  ...(removeLabel?.length ? { removeLabels: removeLabel } : {}),
  ...(due === undefined ? {} : { dueDate: due }),
  ...Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined)),
  ...(status === undefined ? {} : { state: status }),
  // The empty default marks the flag as repeatable; left empty, the labels are not changed.
  ...(label?.length ? { labels: label } : {}),
})

/** `issues create|update` and `issues comments create`, for each write the tracker takes, under the `issues` group. */
export const addTrackerWriteCommands = <R extends WriteRun>(
  issues: Command,
  options: TrackerWriteCommandOptions<R>,
): void => {
  const contextOf = (run: R, command: Command): TrackerWriteContext => {
    if (!run.writes) throw new CliError("configuration_error", "this profile cannot write to its tracker")
    return {
      store: run.store,
      account: run.account,
      writes: run.writes(command),
      ask: terminalAsker(command),
      ...(run.source ? { source: run.source } : {}),
      now: options.now,
    }
  }
  /** The context of a `--dry-run`, which tells whether finding a reference read the tracker. */
  const previewOf = (run: R, command: Command) => {
    const seen = { contacted: false }
    const context = contextOf(run, command)
    const watched = (): TrackerSource => {
      const source = (context.source as () => TrackerSource)()
      const mark =
        <A extends unknown[], T>(call: (...args: A) => T) =>
        (...args: A) => {
          seen.contacted = true
          return call(...args)
        }
      return {
        ...source,
        changes: mark(source.changes.bind(source)) as TrackerSource["changes"],
        ...(source.self ? { self: mark(source.self.bind(source)) } : {}),
        ...(source.identified ? { identified: mark(source.identified.bind(source)) } : {}),
      }
    }
    return { seen, context: { ...context, preview: true, ...(context.source ? { source: watched } : {}) } }
  }
  const refusedOf = (context: TrackerWriteContext, keys: readonly PermissionKey[]) => {
    const { permissions } = context.writes.settings()
    return keys.filter((key) => ["deny", "readonly"].includes(levelFor(permissions, key, TRACKER_WRITE_DEFAULTS).level))
  }
  const REFERENCES = {
    team: "team",
    state: "state",
    assignee: "user",
    project: "project",
    milestone: "milestone",
  } as const
  const LISTS = ["labels", "addLabels", "removeLabels"]
  const planIssue = (command: Command, reference: string | undefined, typed: Typed): Promise<PreviewPlan | undefined> =>
    options.planned(command, async (run) => {
      const { seen, context } = previewOf(run, command)
      const { fields, keys, issue } = await draftTrackerIssue(context, reference, inputOf(typed))
      const shown = async (field: string, value: unknown): Promise<unknown> => {
        const kind = LISTS.includes(field) ? "label" : REFERENCES[field as keyof typeof REFERENCES]
        if (Array.isArray(value)) return Promise.all(value.map((one) => shown(field, one)))
        if (!kind || typeof value !== "string") return value ?? null
        const found = await run.store.tracker.get(run.account, kind, value)
        return { id: value, name: (found?.record as { name?: string } | undefined)?.name ?? null }
      }
      const changes: PreviewPlan["changes"] = []
      for (const [field, value] of Object.entries(fields)) {
        const before = (issue?.record as Record<string, unknown> | undefined)?.[field]
        changes.push({
          field: field.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`),
          ...(issue && !["addLabels", "removeLabels"].includes(field) ? { from: await shown(field, before) } : {}),
          to: await shown(field, value),
        })
      }
      const refusedBy = refusedOf(context, keys)
      return {
        ...(issue ? { target: { id: issue.record.externalId, key: issue.record.key, title: issue.record.title } } : {}),
        changes,
        ...(refusedBy.length ? { refusedBy } : {}),
        serviceContacted: seen.contacted,
      }
    })
  const answered = async (run: R, operationId: string, kind: "issue" | "comment" | "milestone", item: TrackerItem) => {
    const shown = await options.view(run, item)
    return itemOf({
      operation_id: operationId,
      [kind]: shown,
      untrusted: shown.untrusted.map((field) => `${kind}.${field}`),
    })
  }
  const write = (group: Command, name: string, description: string) =>
    answerEntity(
      annotate(group.command(name), { effects: REMOTE_WRITE, offline: false }),
      "tracker_write",
      options.answer,
    ).description(description)
  const fields = (command: Command) =>
    command
      .option("--description <text>", "the issue's text; an empty value clears it")
      .option("--team <team>", "the team, by its id, key or name; left out, the copy's only team")
      .option(
        "--assignee <user>",
        "the user, by id, name, handle or e-mail; empty for none; anyone but you checks issues.assign-others",
      )
      .option(
        "--priority <n>",
        "critical or urgent (1), high (2), medium (3), low (4), none or empty (0), a 0.0–1.0 score or the old 0–4",
      )
      .option("--status <state>", "the workflow state, by its id or a name only one of the team's states has")
      .option(
        "--label <label>",
        "a label by its id or name; repeat it for each; replaces the issue's labels, and one empty value clears them",
        collect,
        [] as string[],
      )
      .option("--project <project>", "the project, by its id, name or a part only it has; empty for none")
      .option("--due <time>", "the day it is due: 2026-12-10, today or 3d from now; empty for none", dueDay)
      .option("--parent <id>", "the issue this one is part of, by its key or id; empty for none")
  const milestoneField = (command: Command) =>
    options.milestones
      ? command.option(
          "--milestone <milestone>",
          "the project's milestone, by its id or name; with no project, its own is set; empty for none",
        )
      : command
  const reference = (command: Command) => command.argument("<issue>", "the issue's key (ENG-12), id or tracker: ref")

  if (options.writes.includes("create"))
    plansPreview(
      options.example(
        milestoneField(
          fields(
            write(issues, "create", "make an issue in the tracker, then store the tracker's copy of it").requiredOption(
              "--title <title>",
              "the issue's title",
            ),
          ),
        ),
        'issues create --title "Example: invoices fail for EUR" --team ENG --label Bug',
        'issues create --title "Example: write the guide" --assignee ada@example.com --priority high --due 2026-12-10',
      ),
      (command) => planIssue(command, undefined, command.opts<Typed>()),
    ).action(async (typed: Typed, command: Command) => {
      await options.within(command, false, async (run) => {
        const done = await createTrackerIssue(contextOf(run, command), inputOf(typed))
        return answered(run, done.operationId, "issue", done.issue)
      })
    })
  if (options.writes.includes("update"))
    plansPreview(
      options.example(
        milestoneField(
          fields(
            reference(
              write(
                issues,
                "update",
                "change an issue in the tracker; what is left out keeps its value; the tracker's copy is stored again",
              ),
            ).option("--title <title>", "the issue's title"),
          ),
        )
          .option(
            "--add-label <label>",
            "a label to add, keeping the others; repeat it for each",
            collect,
            [] as string[],
          )
          .option("--remove-label <label>", "a label to take away; repeat it for each", collect, [] as string[]),
        'issues update ENG-12 --status "In Progress"',
        "issues update ENG-12 --add-label Bug --due 2026-12-10",
      ),
      (command) => planIssue(command, command.processedArgs[0] as string, command.opts<Typed>()),
    ).action(async (issue: string, typed: Typed, command: Command) => {
      await options.within(command, false, async (run) => {
        const done = await updateTrackerIssue(contextOf(run, command), issue, inputOf(typed))
        return answered(run, done.operationId, "issue", done.issue)
      })
    })
  if (options.writes.includes("comment")) {
    const { comments } = options
    markRenamedPermissionKeys(comments, new Map([["issues.comment", TRACKER_WRITE_KEYS.comment]]))
    plansPreview(
      options.example(
        reference(write(comments, "create", "add a comment to an issue in the tracker, then store it")).requiredOption(
          "--text <text>",
          "the comment, as it is to read",
        ),
        'issues comments create ENG-12 --text "Example: fixed in the next release"',
      ),
      (command) =>
        options.planned(command, async (run) => {
          const { record } = await trackerIssueOf(run, command.processedArgs[0] as string)
          return {
            target: { id: record.externalId, key: record.key, title: record.title },
            changes: [{ field: "comment", to: command.opts<{ text: string }>().text }],
          }
        }),
    ).action(async (issue: string, typed: { text: string }, command: Command) => {
      await options.within(command, false, async (run) => {
        const done = await commentTrackerIssue(contextOf(run, command), issue, typed.text)
        return answered(run, done.operationId, "comment", done.comment)
      })
    })
  }
  const { milestones } = options
  if (milestones && options.writes.includes("milestone")) {
    interface TypedMilestone {
      title: string
      project: string
      description?: string
      due?: string
    }
    const milestoneOf = ({ title, project, description, due }: TypedMilestone) => ({
      title,
      project,
      ...(description === undefined ? {} : { description }),
      ...(due === undefined ? {} : { targetDate: due }),
    })
    plansPreview(
      options.example(
        write(milestones, "create", "make a milestone in a project, then store the tracker's copy of it")
          .requiredOption("--title <title>", "the milestone's name")
          .requiredOption("--project <project>", "the project, by its id, name or a part only it has")
          .option("--description <text>", "the milestone's text")
          .option("--due <time>", "its target day: 2026-12-10, today or 3d from now", dueDay),
        'milestones create --title "Example: beta" --project "Billing revamp" --due 2026-12-10',
      ),
      (command) =>
        options.planned(command, async (run) => {
          const { seen, context } = previewOf(run, command)
          const draft = await draftTrackerMilestone(context, milestoneOf(command.opts<TypedMilestone>()))
          return {
            changes: Object.entries(draft).map(([field, to]) => ({ field, to })),
            serviceContacted: seen.contacted,
          }
        }),
    ).action(async (typed: TypedMilestone, command: Command) => {
      await options.within(command, false, async (run) => {
        const done = await createTrackerMilestone(contextOf(run, command), milestoneOf(typed))
        return answered(run, done.operationId, "milestone", done.milestone)
      })
    })
  }
}
