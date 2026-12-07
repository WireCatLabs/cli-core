import { CliError } from "@wirecat/cli-base"
import { annotate, sharedCommand } from "@wirecat/cli-base/commands"
import type { QueryRegistry } from "@wirecat/cli-base/query"
import { type Command, InvalidArgumentError } from "commander"
import * as v from "valibot"
import { answerEntity } from "../../cli/answer-entity.js"
import { inCommandRun, outputFor } from "../../cli/context.js"
import { honoursDryRun } from "../../cli/dry-run-guard.js"
import { LOCAL_READ } from "../../cli/effects.js"
import { type Body, itemOf, listOf, renderAnswer } from "../../cli/envelope.js"
import {
  listQuery,
  nativeField,
  nativeTermLists,
  termField,
  timeBounds,
  typedQuery,
  withQuery,
} from "../../cli/list-query.js"
import { codeReferenceOf } from "../../domain/ref-arguments.js"
import { type CodeRefKind, formatReference, looksLikeReference, parseReference } from "../../domain/references.js"
import { text } from "../../entities/fields.js"
import type { AppIdentity } from "../../ports/app.js"
import { questionLookup } from "../../search/question-plan.js"
import { codeLane } from "../../services/search-all-code.js"
import type { CodeWindow } from "../../store/sqlite/code.js"
import type { CodeHit, MessageStore } from "../../store/store.js"
import type { AccountKey } from "../../store/types.js"
import type { CodeWrite, CodeWrites } from "../writer.js"
import { addCodeWriteCommands } from "./writes.js"

/** The selected profile's code host account, opened for one command: `TrackerRun` fits, so a CLI passes its own. */
export interface CodeRun {
  account: AccountKey
  store: MessageStore
  close?: () => Promise<void>
  /** The host's writer and the profile's levels, for a CLI whose `writes` name any; built for the command run. */
  codeWrites?: (command: Command) => CodeWrites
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
  /** Mounts `<many> list` of the copied revisions under the host's words (gthb: commits); left out, no such list. */
  revisions?: { one: string; many: string }
  /** Mounts `<many> list` of the copied releases under the host's words (gthb: releases); left out, no such list. */
  releases?: { one: string; many: string }
  /**
   * The writes the host's writer takes (`CodeRun.codeWrites`): `<many> update`, `<many> comments create` and
   * `<many> comments reply` are mounted for these, each `deny` until the owner turns its key on. Left out, none.
   */
  writes?: readonly CodeWrite[]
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
const UNTRUSTED_LISTED = ["title", "author"]
const UNTRUSTED_RELEASE_LISTED = ["name", "author"]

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

const REPO = termField("repo", "kw", 'repo:"octo-org/app"', {
  relation: 'the repository\'s "owner/name" in quote marks, its name alone when one has it, or its id',
})
const AUTHOR = termField("author", "kw", "author:octocat", { relation: "a login, an e-mail or the host's user id" })
const timeField = (name: string, example: string, relation: string) =>
  nativeField({ name, type: "time", operators: ["term", "range"], example, relation })
const DATE = (what: string) => timeField("date", "date>=2026-11-01", `${what} in this time`)

const changesQuery = (one: string) =>
  ({
    entity: "code_change",
    backend: "native",
    fields: [
      REPO,
      termField("state", "enum", "state:open", {
        values: ["open", "closed", "merged"],
        relation: `closed is a ${one} closed without merging; repeat for any of several`,
      }),
      AUTHOR,
      timeField("created", "created>=2026-11-01", "opened in this time"),
      timeField("updated", "updated>=7d", "last changed in this time"),
      timeField("merged", "merged:[2026-11-23 TO 2026-11-29]", "merged in this time"),
    ],
  }) as const satisfies QueryRegistry

const REVISIONS_QUERY = {
  entity: "code_revision",
  backend: "native",
  fields: [
    REPO,
    AUTHOR,
    DATE("committed"),
    termField("path", "kw", 'path:"src/auth/"', {
      relation:
        "a file, or a folder and everything under it, in quote marks; a commit a pull request holds matches by its files",
    }),
  ],
} as const satisfies QueryRegistry

const RELEASES_QUERY = {
  entity: "code_release",
  backend: "native",
  fields: [REPO, DATE("published")],
} as const satisfies QueryRegistry

const TIMES = ["created", "updated", "merged", "date"]

/**
 * A list's query as the store's filter: whole-value terms, each field's time window, and the windows in UTC for
 * `meta` (WC-TIME-5); `repeatable` fields keep every value.
 */
const listTerms = (words: string[], registry: QueryRegistry, command: string, repeatable: readonly string[] = []) => {
  const lists = nativeTermLists(listQuery(typedQuery(words), registry, command), command, repeatable)
  const windows: Record<string, CodeWindow> = {}
  const shown: Record<string, { since?: string; until?: string }> = {}
  let timezone: string | undefined
  for (const field of TIMES) {
    const bounds = timeBounds(lists.get(field)?.[0])
    lists.delete(field)
    if (!bounds.meta) continue
    windows[field] = {
      ...(bounds.from === undefined ? {} : { from: bounds.from }),
      ...(bounds.until === undefined ? {} : { until: bounds.until }),
    }
    shown[field] = bounds.meta.window
    timezone = bounds.meta.timezone
  }
  if ([...lists.values()].flat().some((one) => one.operator !== "term" && one.operator !== "phrase"))
    throw new InvalidArgumentError(`${command} takes field:value terms, each one whole value`)
  const values = (field: string) => (lists.get(field) ?? []).map((one) => one.value)
  return {
    values,
    one: (field: string) => values(field)[0],
    windows,
    meta: timezone === undefined ? {} : { meta: { timezone, windows: shown } },
  }
}

const paging = (command: Command) =>
  command
    .option("--limit <n>", `rows per page, 1–${MOST}`, integer(MOST), 50)
    .option("--page <n>", "which page, starting at 1", integer(1_000_000), 1)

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

  const refOf = (run: CodeRun, kind: CodeRefKind, repository: string, id: string) =>
    formatReference({
      type: "code",
      provider: run.account.provider,
      account: run.account.account,
      kind,
      repository,
      id,
    })
  const more = (command: Command, hasMore: boolean, limit: number) => {
    if (hasMore)
      outputFor(command).renderer.note(`more rows than the ${limit} shown: narrow the query, or read on with --page`)
  }
  const groupOf = (name: string) =>
    program.commands.find((command) => command.name() === name) ??
    program.command(name).description(`${name} synced to this computer, read offline`)

  const changes = changesQuery(one)
  example(
    paging(
      withQuery(
        answerEntity(annotate(group.command("list"), { effects: LOCAL_READ }), "code_change", codeView),
        changes,
      ).description(`${one}s in the copy, newest change first; run sync to bring them up to date`),
    ),
    `${many} list state:open author:octocat`,
    `${many} list 'repo:"octo-org/app"' 'merged>=7d'`,
  ).action(async (words: string[], opts: { limit: number; page: number }, command: Command) => {
    const name = `${many} list`
    const terms = listTerms(words, changes, name, ["state"])
    await within(command, async (run) => {
      const repository = terms.one("repo")
      const author = terms.one("author")
      const found = await run.store.code.changes(run.account, {
        ...(repository === undefined ? {} : { repository }),
        ...(author === undefined ? {} : { author }),
        states: terms.values("state").map((state) => state.toLowerCase() as "open" | "closed" | "merged"),
        ...terms.windows,
        limit: opts.limit,
        offset: (opts.page - 1) * opts.limit,
      })
      more(command, found.hasMore, opts.limit)
      return listOf(name, {
        items: found.items.map(({ repository, author, record }) => ({
          kind: "change",
          ref: refOf(run, "change", repository.externalId, record.externalId),
          repository: repository.fullName,
          number: record.number,
          title: record.title,
          status: record.status,
          draft: record.draft,
          author,
          review_decision: record.reviewDecision ?? null,
          source_ref: record.sourceRef ?? null,
          target_ref: record.targetRef ?? null,
          created_at: iso(record.createdAt),
          updated_at: iso(record.updatedAt),
          merged_at: iso(record.mergedAt),
          closed_at: iso(record.closedAt),
          url: record.url ?? null,
          untrusted: UNTRUSTED_LISTED,
        })),
        limit: opts.limit,
        page: opts.page,
        has_more: found.hasMore,
        ...terms.meta,
        ...(words.length ? { args: { query: words } } : {}),
      })
    })
  })

  if (options.revisions) {
    const name = `${options.revisions.many} list`
    example(
      paging(
        withQuery(
          answerEntity(
            annotate(groupOf(options.revisions.many).command("list"), { effects: LOCAL_READ }),
            "code_revision",
            codeView,
          ),
          REVISIONS_QUERY,
        ).description(`${options.revisions.one}s in the copy, newest first; run sync to bring them up to date`),
      ),
      `${name} repo:app date>=2026-11-01`,
      `${name} author:octocat 'path:"src/auth/"'`,
    ).action(async (words: string[], opts: { limit: number; page: number }, command: Command) => {
      const terms = listTerms(words, REVISIONS_QUERY, name)
      await within(command, async (run) => {
        const repository = terms.one("repo")
        const author = terms.one("author")
        const path = terms.one("path")
        const committed = terms.windows.date
        const found = await run.store.code.revisions(run.account, {
          ...(repository === undefined ? {} : { repository }),
          ...(author === undefined ? {} : { author }),
          ...(path === undefined ? {} : { path }),
          ...(committed ? { committed } : {}),
          limit: opts.limit,
          offset: (opts.page - 1) * opts.limit,
        })
        more(command, found.hasMore, opts.limit)
        // A walk stops at its floor: older commits are not missing from the repository, only from the copy.
        const missing = found.history.flatMap(({ repository, from, done }) =>
          !done
            ? [{ field: "items", why: `${repository}: the history is still being read; run sync to read on` }]
            : from !== null && (committed?.from === undefined || committed.from < from)
              ? [{ field: "items", why: `${repository}: the copy holds commits from ${iso(from)} on` }]
              : [],
        )
        return listOf(name, {
          items: found.items.map((revision) => ({
            kind: "revision",
            ref: refOf(run, "revision", revision.repository.externalId, revision.externalId),
            repository: revision.repository.fullName,
            sha: revision.externalId,
            title: revision.title,
            author: revision.author,
            committed_at: iso(revision.committedAt),
            url: revision.url,
            untrusted: UNTRUSTED_LISTED,
          })),
          limit: opts.limit,
          page: opts.page,
          has_more: found.hasMore,
          ...terms.meta,
          ...(missing.length ? { missing } : {}),
          ...(words.length ? { args: { query: words } } : {}),
        })
      })
    })
  }

  if (options.releases) {
    const name = `${options.releases.many} list`
    example(
      paging(
        withQuery(
          answerEntity(
            annotate(groupOf(options.releases.many).command("list"), { effects: LOCAL_READ }),
            "code_release",
            codeView,
          ),
          RELEASES_QUERY,
        ).description(`${options.releases.one}s in the copy, newest first; drafts last`),
      ),
      `${name} 'repo:"octo-org/app"'`,
      `${name} date>=2026-01-01`,
    ).action(async (words: string[], opts: { limit: number; page: number }, command: Command) => {
      const terms = listTerms(words, RELEASES_QUERY, name)
      await within(command, async (run) => {
        const repository = terms.one("repo")
        const published = terms.windows.date
        const found = await run.store.code.releases(run.account, {
          ...(repository === undefined ? {} : { repository }),
          ...(published ? { published } : {}),
          limit: opts.limit,
          offset: (opts.page - 1) * opts.limit,
        })
        more(command, found.hasMore, opts.limit)
        return listOf(name, {
          items: found.items.map((release) => ({
            kind: "release",
            ref: refOf(run, "release", release.repository.externalId, release.externalId),
            repository: release.repository.fullName,
            tag_name: release.tagName,
            name: release.name,
            prerelease: release.prerelease,
            author: release.author,
            published_at: iso(release.publishedAt),
            url: release.url,
            untrusted: UNTRUSTED_RELEASE_LISTED,
          })),
          limit: opts.limit,
          page: opts.page,
          has_more: found.hasMore,
          ...terms.meta,
          ...(words.length ? { args: { query: words } } : {}),
        })
      })
    })
  }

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

  if (options.writes?.length)
    addCodeWriteCommands(group, { writes: options.writes, words: options.words, open: options.open, within, example })
}

/**
 * The code host's read commands over the store, under the CLI's own word for a change (gthb's `pulls`):
 * `<many> list [query…]`, `<many> search <words…>` and `<many> show <owner/name#n | code: ref>`, and the lists of
 * `revisions` and `releases` under the words given for them (gthb's `commits list`, `releases list`). A provider
 * entry's `opens.code` names the `show` command, so every `code:` ref `search all` prints is accepted back.
 * @experimental
 */
export const addCodeCommands = honoursDryRun(sharedCommand(addCodeCommandsDefinition))
