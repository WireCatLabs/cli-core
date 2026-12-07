import { CliError } from "@wirecat/cli-base"
import type { CodeChange } from "../domain/code.js"
import { codeReferenceOf } from "../domain/ref-arguments.js"
import { looksLikeReference, parseReference } from "../domain/references.js"
import type { Asker } from "../sends/guard.js"
import { profileWrite } from "../sends/profile-writes.js"
import { newOperationId } from "../sends/send-id.js"
import type { CodeStored } from "../store/sqlite/code.js"
import type { CodeCommentView } from "../store/sqlite/code-discussion.js"
import type { MessageStore } from "../store/store.js"
import type { AccountKey } from "../store/types.js"
import {
  type CodeChangeFields,
  type CodeWrite,
  type CodeWrites,
  type CodeWriteTarget,
  type CodeWritten,
  codeWriteDefaults,
  codeWriteKeys,
} from "./writer.js"

export interface CodeWriteContext {
  store: MessageStore
  account: AccountKey
  writes: CodeWrites
  /** A terminal's question, or an agent's go-ahead. */
  ask: Asker
  /** The CLI's words for a change: `pull request`, `pulls`. */
  words: { one: string; many: string }
}

/** What a write found in the copy before it sent anything. */
export interface CodeWriteFound {
  target: CodeWriteTarget
  title: string
}

export interface CodeWriteDone {
  operationId: string
  found: CodeWriteFound
  written: CodeWritten
}

/** `owner/name#431`, or `name#431` when one repository has that name. */
const NUMBERED = /^(.+)#(\d+)$/

const refuse = (message: string, param?: string, details: Record<string, unknown> = {}) =>
  new CliError("validation_error", message, {
    reason: "code.write",
    sent: false,
    ...(param ? { param } : {}),
    ...details,
  })

const supported = (context: CodeWriteContext, write: CodeWrite) => {
  if (!context.writes.writer.writes.includes(write))
    throw new CliError("validation_error", `this host takes no ${context.words.many} ${write}`, {
      reason: "code.write-unsupported",
      sent: false,
    })
}

/**
 * The change a write names, found in the copy only: `owner/name#n` or its `code:` ref. A change the copy does not hold
 * is refused, so a write never reaches a repository the profile does not copy.
 */
export const codeWriteTarget = async (
  context: Pick<CodeWriteContext, "store" | "account" | "words">,
  reference: string,
): Promise<CodeWriteFound & { stored: CodeStored<CodeChange> }> => {
  const { one } = context.words
  const trimmed = reference.trim()
  const ref = codeReferenceOf(trimmed, context.account, ["change"])
  if (!ref && looksLikeReference(trimmed))
    throw refuse(`${trimmed} names a ${parseReference(trimmed).type}; this takes a ${one}: owner/name#number`)
  const numbered = ref ? undefined : NUMBERED.exec(trimmed)
  if (!ref && !numbered) throw refuse(`a ${one} is owner/name#number or a code: ref, not ${trimmed}`)
  const repository = ref?.repository ?? (numbered?.[1] as string)
  const found = await context.store.code.repository(context.account, repository)
  // `owner/name#n` names a repository by its name: the store's lookup tries an external id first.
  const named = (full: string) => {
    const typed = repository.toLowerCase()
    return full.toLowerCase() === typed || full.toLowerCase().split("/").pop() === typed
  }
  const held = found && (ref || named(found.record.fullName)) ? found : undefined
  if (held && (held.deletedAt !== null || held.status !== "active"))
    throw refuse(
      `${held.record.fullName} is no longer in this profile's copy; a write goes only to a repository it copies`,
    )
  const stored = held && (await context.store.code.change(context.account, repository, ref?.id ?? `#${numbered?.[2]}`))
  if (!held || !stored)
    throw new CliError("validation_error", `no ${one} ${trimmed} in the copy; run sync, then try again`, {
      reason: "code.reference",
      sent: false,
    })
  if (stored.deletedAt !== null) throw refuse(`${trimmed} is gone from the host since the last sync`)
  const { record } = stored
  return {
    stored,
    title: record.title,
    target: {
      repository: held.record.externalId,
      repositoryName: held.record.fullName,
      change: record.externalId,
      number: record.number,
      status: record.status,
    },
  }
}

const textOf = (body: string, param: string) => {
  if (body.trim() === "") throw refuse("a comment is never empty", param)
  return body
}

const sent = async (
  context: CodeWriteContext,
  write: CodeWrite,
  found: CodeWriteFound,
  act: (options: { operationId: string; confirmed: string[] }) => Promise<CodeWritten>,
): Promise<CodeWriteDone> => {
  const operationId = newOperationId()
  const { many } = context.words
  const written = await profileWrite(
    {
      writes: context.writes,
      ask: context.ask,
      builtIn: codeWriteDefaults(many),
      key: codeWriteKeys(many)[write],
      operationId,
      where: `the ${context.words.one}`,
    },
    (confirmed) => act({ operationId, confirmed }),
  )
  return { operationId, found, written }
}

export const commentCodeChange = async (
  context: CodeWriteContext,
  reference: string,
  body: string,
): Promise<CodeWriteDone> => {
  supported(context, "comment")
  textOf(body, "--text")
  const found = await codeWriteTarget(context, reference)
  return sent(context, "comment", found, (options) => context.writes.writer.comment(found.target, body, options))
}

/**
 * The review comment a reply answers: one on a line that starts its thread. A conversation comment has no thread, and
 * a reply in a thread answers its first comment, which the error names.
 */
export const codeThreadStart = async (
  context: Pick<CodeWriteContext, "store" | "account">,
  stored: CodeStored<CodeChange>,
  comment: string,
): Promise<CodeCommentView> => {
  const discussion = await context.store.code.discussion(context.account, stored.id)
  const found = discussion?.comments.find((one) => one.externalId === comment.trim())
  if (!found)
    throw new CliError(
      "validation_error",
      `no comment ${comment} on #${stored.record.number} in the copy; run sync, then try again`,
      { reason: "code.reference", sent: false },
    )
  if (found.kind !== "line")
    throw refuse(
      `comment ${comment} is on the conversation, which has no threads: add a comment with comments create`,
      "<comment>",
    )
  if (found.replyTo !== null)
    throw refuse(`comment ${comment} is a reply; reply to ${found.replyTo}, which starts its thread`, "<comment>", {
      thread: found.replyTo,
    })
  return found
}

export const replyCodeComment = async (
  context: CodeWriteContext,
  reference: string,
  comment: string,
  body: string,
): Promise<CodeWriteDone> => {
  supported(context, "reply")
  textOf(body, "--text")
  const found = await codeWriteTarget(context, reference)
  const start = await codeThreadStart(context, found.stored, comment)
  return sent(context, "reply", found, (options) =>
    context.writes.writer.reply(found.target, start.externalId, body, options),
  )
}

const LISTS = ["addLabels", "removeLabels", "addAssignees", "removeAssignees"] as const

/** The fields as typed, checked against the change before anything is sent. */
export const codeChangeFields = (found: CodeWriteFound, typed: CodeChangeFields, one: string): CodeChangeFields => {
  const fields: CodeChangeFields = {}
  if (typed.status !== undefined) {
    if (typed.status !== "open" && typed.status !== "closed") throw refuse("--status is open or closed", "--status")
    if (found.target.status === "merged") throw refuse(`a merged ${one} can be neither closed nor reopened`, "--status")
    fields.status = typed.status
  }
  for (const list of LISTS) {
    const names = [...new Set((typed[list] ?? []).map((name) => name.trim()).filter(Boolean))]
    if (names.length) fields[list] = names
  }
  const both = (add: readonly string[] = [], remove: readonly string[] = []) =>
    add.filter((name) => remove.some((other) => other.toLowerCase() === name.toLowerCase()))
  const twice = [...both(fields.addLabels, fields.removeLabels), ...both(fields.addAssignees, fields.removeAssignees)]
  if (twice.length) throw refuse(`${twice.join(", ")} is both added and taken away; name it once`)
  if (Object.keys(fields).length === 0)
    throw refuse(
      "nothing would change: name --status, --add-label, --remove-label, --add-assignee or --remove-assignee",
    )
  return fields
}

export const updateCodeChange = async (
  context: CodeWriteContext,
  reference: string,
  typed: CodeChangeFields,
): Promise<CodeWriteDone> => {
  supported(context, "update")
  const found = await codeWriteTarget(context, reference)
  const fields = codeChangeFields(found, typed, context.words.one)
  return sent(context, "update", found, (options) => context.writes.writer.updateChange(found.target, fields, options))
}
