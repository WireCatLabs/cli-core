import { CliError, isCliError } from "@wirecat/cli-base"
import { annotate } from "@wirecat/cli-base/commands"
import type { Command } from "commander"
import * as v from "valibot"
import { answerEntity } from "../../cli/answer-entity.js"
import { REMOTE_WRITE } from "../../cli/effects.js"
import { type Body, itemOf } from "../../cli/envelope.js"
import { terminalAsker } from "../../cli/messenger/ask.js"
import { type PreviewPlan, plansPreview } from "../../cli/preview-plan.js"
import { text } from "../../entities/fields.js"
import { DEFAULT_PERMISSIONS, levelFor } from "../../sends/permissions.js"
import { type CodeChangeFields, type CodeWrite, type CodeWrites, codeWriteDefaults, codeWriteKeys } from "../writer.js"
import {
  type CodeWriteContext,
  type CodeWriteDone,
  codeChangeFields,
  codeThreadStart,
  codeWriteTarget,
  commentCodeChange,
  replyCodeComment,
  updateCodeChange,
} from "../writes.js"
import type { CodeRun } from "./index.js"

export interface CodeWriteCommandOptions {
  writes: readonly CodeWrite[]
  words: { one: string; many: string }
  open: (command: Command, access: { readOnly: boolean }) => Promise<CodeRun>
  within: (command: Command, work: (run: CodeRun) => Promise<Body>) => Promise<void>
  example: (command: Command, ...lines: string[]) => Command
}

/** The host's text: the title, and what it answered back, which an agent reads as data. */
const UNTRUSTED_WRITE = ["change.title", "change.labels", "change.assignees", "comment.body"]

const codeWrite = v.strictObject({
  operation_id: text,
  change: v.looseObject({ repository: text, number: v.number() }),
  comment: v.optional(v.looseObject({ external_id: text })),
  untrusted: v.array(text),
})

const collect = (value: string, previous: string[] = []) => [...previous, value]

interface TypedUpdate {
  status?: string
  addLabel?: string[]
  removeLabel?: string[]
  addAssignee?: string[]
  removeAssignee?: string[]
}

const fieldsOf = (typed: TypedUpdate): CodeChangeFields => ({
  ...(typed.status === undefined ? {} : { status: typed.status.trim().toLowerCase() as "open" | "closed" }),
  ...(typed.addLabel?.length ? { addLabels: typed.addLabel } : {}),
  ...(typed.removeLabel?.length ? { removeLabels: typed.removeLabel } : {}),
  ...(typed.addAssignee?.length ? { addAssignees: typed.addAssignee } : {}),
  ...(typed.removeAssignee?.length ? { removeAssignees: typed.removeAssignee } : {}),
})

/**
 * `<many> update`, `<many> comments create` and `<many> comments reply`, for each write the host's writer takes. Each
 * is `deny` until the owner turns its own key on, asks at `ask`, and is sent once.
 */
export const addCodeWriteCommands = (group: Command, options: CodeWriteCommandOptions): void => {
  const { one, many } = options.words
  const keys = codeWriteKeys(many)
  const defaults = codeWriteDefaults(many)

  const writesOf = (run: CodeRun, command: Command): CodeWrites => {
    if (!run.codeWrites) throw new CliError("configuration_error", `this profile cannot write to its ${many}`)
    return run.codeWrites(command)
  }
  const contextOf = (run: CodeRun, command: Command): CodeWriteContext => ({
    store: run.store,
    account: run.account,
    writes: writesOf(run, command),
    ask: terminalAsker(command),
    words: options.words,
  })

  /** For a `--dry-run`: the profile open to read, the target found in the copy, and nothing sent. */
  const planned = async (
    command: Command,
    write: CodeWrite,
    work: (run: CodeRun) => Promise<Omit<PreviewPlan, "refusedBy">>,
  ): Promise<PreviewPlan | undefined> => {
    let run: CodeRun
    try {
      run = await options.open(command, { readOnly: true })
    } catch (error) {
      if (isCliError(error) && (error.code === "authentication_error" || error.details?.reason === "profile.unknown"))
        return undefined
      throw error
    }
    try {
      const writes = writesOf(run, command)
      if (!writes.writer.writes.includes(write))
        throw new CliError("validation_error", `this host takes no ${many} ${write}`, {
          reason: "code.write-unsupported",
          sent: false,
        })
      const plan = await work(run)
      const settings = writes.settings()
      const level = levelFor(settings.permissions, keys[write], {
        ...DEFAULT_PERMISSIONS,
        ...defaults,
        ...settings.permissionDefaults,
      }).level
      return { ...plan, ...(level === "deny" || level === "readonly" ? { refusedBy: [keys[write]] } : {}) }
    } finally {
      await run.close?.()
    }
  }

  const answered = (done: CodeWriteDone): Body => {
    const { target, title } = done.found
    const { written } = done
    return itemOf({
      operation_id: done.operationId,
      change: {
        repository: target.repositoryName,
        number: target.number,
        title,
        ...(written.change ?? { status: target.status }),
        url: written.comment ? null : written.url,
      },
      ...(written.comment
        ? {
            comment: {
              external_id: written.comment.externalId,
              body: written.comment.body,
              ...(written.comment.inReplyTo ? { in_reply_to: written.comment.inReplyTo } : {}),
              url: written.url,
            },
          }
        : {}),
      untrusted: UNTRUSTED_WRITE,
    })
  }

  const write = (parent: Command, name: string, description: string) =>
    answerEntity(
      annotate(parent.command(name), { effects: REMOTE_WRITE, offline: false }),
      "code_write",
      codeWrite,
    ).description(description)
  const reference = (command: Command) =>
    command.argument(`<${one.replaceAll(" ", "-")}>`, `owner/name#number, or the code: ref of the ${one}`)
  const target = (run: CodeRun, given: string) => codeWriteTarget({ ...run, words: options.words }, given)
  const shownTarget = (found: Awaited<ReturnType<typeof target>>) => ({
    repository: found.target.repositoryName,
    number: found.target.number,
    title: found.title,
    status: found.target.status,
  })

  if (options.writes.includes("update"))
    plansPreview(
      options.example(
        reference(
          write(
            group,
            "update",
            `close or reopen a ${one}, or add and take away its labels and assignees; the rest is kept`,
          ),
        )
          .option("--status <state>", `open or closed; a merged ${one} takes neither`)
          .option("--add-label <label>", "a label to add, by its name; repeat it for each", collect, [] as string[])
          .option("--remove-label <label>", "a label to take away; repeat it for each", collect, [] as string[])
          .option(
            "--add-assignee <login>",
            "a person to assign, by their login; repeat it for each",
            collect,
            [] as string[],
          )
          .option("--remove-assignee <login>", "a person to unassign; repeat it for each", collect, [] as string[]),
        `${many} update octo-org/app#431 --status closed`,
        `${many} update octo-org/app#431 --add-label bug --add-assignee octocat`,
      ),
      (command) =>
        planned(command, "update", async (run) => {
          const found = await target(run, command.processedArgs[0] as string)
          const fields = codeChangeFields(found, fieldsOf(command.opts<TypedUpdate>()), one)
          return {
            target: shownTarget(found),
            changes: Object.entries(fields).map(([field, to]) => ({
              field: field.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`),
              ...(field === "status" ? { from: found.target.status } : {}),
              to,
            })),
          }
        }),
    ).action(async (given: string, typed: TypedUpdate, command: Command) => {
      await options.within(command, async (run) =>
        answered(await updateCodeChange(contextOf(run, command), given, fieldsOf(typed))),
      )
    })

  if (!options.writes.includes("comment") && !options.writes.includes("reply")) return
  const comments =
    group.commands.find((command) => command.name() === "comments") ??
    group.command("comments").description(`comments on ${many}, written to the host`)

  if (options.writes.includes("comment"))
    plansPreview(
      options.example(
        reference(write(comments, "create", `add a comment to a ${one}'s conversation`)).requiredOption(
          "--text <text>",
          "the comment, as it is to read",
        ),
        `${many} comments create octo-org/app#431 --text "Example: looks good once the tests pass"`,
      ),
      (command) =>
        planned(command, "comment", async (run) => {
          const found = await target(run, command.processedArgs[0] as string)
          return {
            target: shownTarget(found),
            changes: [{ field: "comment", to: command.opts<{ text: string }>().text }],
          }
        }),
    ).action(async (given: string, typed: { text: string }, command: Command) => {
      await options.within(command, async (run) =>
        answered(await commentCodeChange(contextOf(run, command), given, typed.text)),
      )
    })

  if (options.writes.includes("reply"))
    plansPreview(
      options.example(
        reference(
          write(
            comments,
            "reply",
            `reply in the thread a review comment on a line starts; its id is the external_id ${many} show prints`,
          ),
        )
          .argument("<comment>", "the first comment of the thread, by its external_id")
          .requiredOption("--text <text>", "the reply, as it is to read"),
        `${many} comments reply octo-org/app#431 2001 --text "Example: fixed in the next commit"`,
      ),
      (command) =>
        planned(command, "reply", async (run) => {
          const [given, comment] = command.processedArgs as [string, string]
          const found = await target(run, given)
          const start = await codeThreadStart(run, found.stored, comment)
          return {
            target: { ...shownTarget(found), comment: start.externalId, path: start.path, line: start.line },
            changes: [{ field: "reply", to: command.opts<{ text: string }>().text }],
          }
        }),
    ).action(async (given: string, comment: string, typed: { text: string }, command: Command) => {
      await options.within(command, async (run) =>
        answered(await replyCodeComment(contextOf(run, command), given, comment, typed.text)),
      )
    })
}
