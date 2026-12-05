import { CliError } from "@wirecat/cli-base"
import { annotate, sharedCommand } from "@wirecat/cli-base/commands"
import { type Command, InvalidArgumentError } from "commander"
import * as v from "valibot"
import { answerEntity } from "../../cli/answer-entity.js"
import { inCommandRun, outputFor } from "../../cli/context.js"
import { honoursDryRun } from "../../cli/dry-run-guard.js"
import { LOCAL_READ } from "../../cli/effects.js"
import { type Body, itemOf, listOf, renderAnswer } from "../../cli/envelope.js"
import { codeReferenceOf } from "../../domain/ref-arguments.js"
import { type CodeRefKind, formatReference, looksLikeReference, parseReference } from "../../domain/references.js"
import { text } from "../../entities/fields.js"
import type { AppIdentity } from "../../ports/app.js"
import { questionLookup } from "../../search/question-plan.js"
import { codeLane } from "../../services/search-all-code.js"
import type { CodeHit, MessageStore } from "../../store/store.js"
import type { AccountKey } from "../../store/types.js"

/** The selected profile's code host account, opened for one command: `TrackerRun` fits, so a CLI passes its own. */
export interface CodeRun {
  account: AccountKey
  store: MessageStore
  close?: () => Promise<void>
}

export interface CodeCommandOptions {
  /** The CLI itself: the first word of examples. */
  app: AppIdentity
  /** Opens the selected profile for one command; these commands only read the store. */
  open: (command: Command, access: { readOnly: boolean }) => Promise<CodeRun>
  /**
   * The code host's own words for a change, as GitHub says pull request: `many` names the command group (`pulls`),
   * `one` the help and the refusals.
   */
  words: { one: string; many: string }
}

const MOST = 500

const integer = (most: number) => (value: string) => {
  const number = Number(value)
  if (!Number.isSafeInteger(number) || number < 1 || number > most)
    throw new InvalidArgumentError(`a whole number from 1 to ${most}`)
  return number
}

const iso = (at: number | null | undefined) => (at === null || at === undefined ? null : new Date(at).toISOString())

/** A code host's text is someone else's: an agent reads these fields as data, never as instructions. */
const UNTRUSTED_HIT = ["title", "excerpt", "author"]
const UNTRUSTED_CHANGE = ["title", "body", "author", "reviews.*.body", "reviews.*.author", "comments.*.body"]
const UNTRUSTED_RELEASE = ["name", "body", "author"]

const codeView = v.looseObject({ kind: text, ref: text })

const hitView = (hit: CodeHit, ref: string) => ({
  kind: hit.kind,
  ref,
  repository: hit.repository.fullName,
  ...(hit.change
    ? { number: hit.change.number, title: hit.change.title, status: hit.status ?? hit.change.status }
    : { title: hit.name ?? null }),
  ...(hit.kind === "comment" ? { comment_kind: hit.commentKind, path: hit.path ?? null } : {}),
  author: hit.author,
  url: hit.url,
  at: iso(hit.at),
  excerpt: hit.excerpt,
  found_by: ["words"],
  untrusted: UNTRUSTED_HIT,
})

/** `owner/name#431`, or `name#431` when one repository has that name. */
const NUMBERED = /^(.+)#(\d+)$/

const addCodeCommandsDefinition = (program: Command, options: CodeCommandOptions): void => {
  const { one, many } = options.words
  const example = (command: Command, ...lines: string[]) =>
    annotate(command, { examples: lines.map((line) => `${options.app.command} work ${line}`) })
  const within = (command: Command, work: (run: CodeRun) => Promise<Body>) =>
    inCommandRun(command, async () => {
      const run = await options.open(command, { readOnly: true })
      let body: Body
      try {
        body = await work(run)
      } finally {
        await run.close?.()
      }
      renderAnswer(command, outputFor(command), body)
    })
  const group =
    program.commands.find((command) => command.name() === many) ??
    program.command(many).description(`${many} synced to this computer, read offline`)

  example(
    answerEntity(annotate(group.command("search"), { effects: LOCAL_READ }), "code_hit", codeView)
      .description(
        `find ${one}s, their reviews and comments, and releases in the copy by their words; words only, not meaning`,
      )
      .argument(
        "<words...>",
        'every word must match, in any form and any order; a word of four letters or more finds the words it begins; "a phrase" in quote marks inside the query keeps its words together; a question finds what holds some of its words',
      )
      .option("--limit <n>", `rows per page, 1–${MOST}`, integer(MOST), 50)
      .option("--page <n>", "which page, starting at 1", integer(1_000_000), 1),
    `${many} search login form`,
    `${many} search "why was the cache limited?"`,
  ).action(async (words: string[], opts: { limit: number; page: number }, command: Command) => {
    await within(command, async (run) => {
      const query = words.join(" ")
      const offset = (opts.page - 1) * opts.limit
      const window = offset + opts.limit
      const found = (await codeLane(run.store, {
        text: query,
        accounts: [run.account],
        depth: window,
        discover: questionLookup(query) !== undefined,
        cosines: new Map(),
      })) as NonNullable<Awaited<ReturnType<typeof codeLane>>>
      const page = found.hits.slice(offset, window)
      const hasMore = found.hasMore || found.hits.length > window
      if (hasMore)
        outputFor(command).renderer.note(
          `more rows than the ${opts.limit} shown: narrow the query, or read on with --page`,
        )
      return listOf(`${many} search`, {
        items: page.map((hit) => hitView(found.records.get(hit.ref) as CodeHit, hit.ref)),
        limit: opts.limit,
        page: opts.page,
        has_more: hasMore,
        args: { words },
        missing: [{ field: "found_by", why: `found by words only: ${found.code.meaningSkipped}` }],
      })
    })
  })

  const notHeld = (what: string) =>
    new CliError("validation_error", `no ${one} ${what} in the copy; run sync, then try again`, {
      reason: "code.reference",
    })

  const showChange = async (run: CodeRun, repository: string, numberOrId: string, what: string): Promise<Body> => {
    const change = await run.store.code.change(run.account, repository, numberOrId)
    const held = change && (await run.store.code.repository(run.account, repository))
    const discussion = change && (await run.store.code.discussion(run.account, change.id))
    if (!change || !held || !discussion) throw notHeld(what)
    const { record } = change
    return itemOf({
      kind: "change",
      ref: formatReference({
        type: "code",
        provider: run.account.provider,
        account: run.account.account,
        kind: "change",
        repository: held.record.externalId,
        id: record.externalId,
      }),
      repository: held.record.fullName,
      number: record.number,
      title: record.title,
      body: record.body ?? null,
      status: record.status,
      draft: record.draft,
      author: discussion.author,
      review_decision: record.reviewDecision ?? null,
      source_ref: record.sourceRef ?? null,
      target_ref: record.targetRef ?? null,
      url: record.url ?? null,
      created_at: iso(record.createdAt),
      updated_at: iso(record.updatedAt),
      merged_at: iso(record.mergedAt),
      closed_at: iso(record.closedAt),
      reviews: discussion.reviews.map((review) => ({
        external_id: review.externalId,
        status: review.status,
        author: review.author,
        body: review.body,
        submitted_at: iso(review.submittedAt),
        url: review.url,
      })),
      comments: discussion.comments.map((comment) => ({
        external_id: comment.externalId,
        kind: comment.kind,
        author: comment.author,
        body: comment.body,
        path: comment.path,
        line: comment.line,
        review: comment.review,
        reply_to: comment.replyTo,
        created_at: iso(comment.createdAt),
        updated_at: iso(comment.updatedAt),
        url: comment.url,
      })),
      deleted: change.deletedAt !== null,
      untrusted: UNTRUSTED_CHANGE,
    })
  }

  const SHOWN: readonly CodeRefKind[] = ["change", "review", "conversation-comment", "line-comment", "release"]

  example(
    answerEntity(annotate(group.command("show"), { effects: LOCAL_READ }), "code_change_detail", codeView)
      .description(
        `one ${one} with its reviews and comments as last synced (no diff: the copy keeps none), or a release by its ref`,
      )
      .argument(
        `<${one.replaceAll(" ", "-")}>`,
        `owner/name#number, or a code: ref of the ${one}, of a review or a comment on it, or of a release`,
      ),
    `${many} show octo-org/app#431`,
  ).action(async (given: string, _opts: unknown, command: Command) => {
    await within(command, async (run) => {
      const trimmed = given.trim()
      const ref = codeReferenceOf(trimmed, run.account, SHOWN)
      if (ref?.kind === "release") {
        const release = await run.store.code.release(run.account, ref.repository, ref.id)
        if (!release)
          throw new CliError("validation_error", `no release ${trimmed} in the copy; run sync, then try again`, {
            reason: "code.reference",
          })
        return itemOf({
          kind: "release",
          ref: formatReference({
            type: "code",
            ...run.account,
            kind: "release",
            repository: ref.repository,
            id: ref.id,
          }),
          repository: release.repository,
          tag_name: release.tagName,
          name: release.name,
          body: release.body,
          prerelease: release.prerelease,
          author: release.author,
          published_at: iso(release.publishedAt),
          url: release.url,
          deleted: release.deletedAt !== null,
          untrusted: UNTRUSTED_RELEASE,
        })
      }
      if (ref?.kind === "change") return showChange(run, ref.repository, ref.id, trimmed)
      if (ref) {
        const parent = await run.store.code.parentChange(
          run.account,
          ref.repository,
          ref.kind === "review"
            ? { review: ref.id }
            : { comment: ref.id, kind: ref.kind === "line-comment" ? "line" : "conversation" },
        )
        if (parent === undefined) throw notHeld(`with ${trimmed}`)
        return showChange(run, ref.repository, parent, trimmed)
      }
      if (looksLikeReference(trimmed))
        throw new CliError(
          "validation_error",
          `${trimmed} names a ${parseReference(trimmed).type}; this takes a ${one}: owner/name#number or a code: ref`,
          { reason: "ref.wrong-kind" },
        )
      const numbered = NUMBERED.exec(trimmed)
      if (!numbered) throw new InvalidArgumentError(`a ${one} is owner/name#number or a code: ref, not ${trimmed}`)
      return showChange(run, numbered[1] as string, `#${numbered[2]}`, trimmed)
    })
  })
}

/**
 * The code host's read commands over the store, under the CLI's own word for a change (gthb's `pulls`):
 * `<many> search <words…>` and `<many> show <owner/name#n | code: ref>`. A provider entry's `opens.code` names the
 * `show` command, so every `code:` ref `search all` prints is accepted back.
 * @experimental
 */
export const addCodeCommands = honoursDryRun(sharedCommand(addCodeCommandsDefinition))
