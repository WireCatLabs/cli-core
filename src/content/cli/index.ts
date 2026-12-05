import { readFileSync } from "node:fs"
import { basename } from "node:path"
import { CliError, singleLine } from "@wirecat/cli-base"
import { annotate, sharedCommand } from "@wirecat/cli-base/commands"
import type { QueryRegistry } from "@wirecat/cli-base/query"
import type { NextStep } from "@wirecat/cli-base/standards"
import { type Command, InvalidArgumentError } from "commander"
import * as v from "valibot"
import { answerEntity } from "../../cli/answer-entity.js"
import { environmentOf, inCommandRun, outputFor, runBudgetOf } from "../../cli/context.js"
import { honoursDryRun } from "../../cli/dry-run-guard.js"
import { allowDeletionsOption, FETCH, LOCAL_READ, NO_EFFECTS, REMOTE_WRITE } from "../../cli/effects.js"
import { type Body, itemOf, listOf, renderAnswer } from "../../cli/envelope.js"
import {
  listQuery,
  nativeField,
  nativeTermLists,
  termField,
  timeBounds,
  typedQuery,
  unfilteredQuery,
  withQuery,
} from "../../cli/list-query.js"
import { terminalAsker } from "../../cli/messenger/ask.js"
import { plansPreview } from "../../cli/preview-plan.js"
import { commandAt, nextStep, rootOf } from "../../cli/steps.js"
import { CONTENT_KINDS, type ContentPost, POST_STATUSES, POST_TYPES, type PostStatus } from "../../domain/content.js"
import { aheadOf } from "../../domain/moment.js"
import { chosenTextModel } from "../../embeddings/models.js"
import { count, text } from "../../entities/fields.js"
import type { AppIdentity } from "../../ports/app.js"
import { typedWordsQuery } from "../../search/words-query.js"
import { refusedPlace } from "../../sends/upload.js"
import { searchContent } from "../../services/search-all-content.js"
import type { ContentFilter, ContentItem } from "../../store/sqlite/content.js"
import type { MessageStore } from "../../store/store.js"
import type { AccountKey } from "../../store/types.js"
import type { ContentSource } from "../source.js"
import { syncContent } from "../sync.js"
import type { ContentAttachment, ContentDraft, ContentFields, ContentPublishing } from "../writer.js"
import {
  type ContentPublishContext,
  type ContentPublishes,
  type ContentWriteContext,
  type ContentWrites,
  createPost,
  deletePost,
  publishNow,
  publishPost,
  removePost,
  schedulePost,
  unpublishPost,
  updatePost,
  visibilityOf,
} from "../writes.js"

/** The selected profile's content account, opened for one command and closed before its answer is printed. */
export interface ContentRun {
  account: AccountKey
  store: MessageStore
  /**
   * The source, built on first use: a command that only reads the store never reads the sign-in. A channel that
   * publishes on create has none.
   */
  source?: () => ContentSource
  /** The writer and the profile's levels, built on first use; absent, the profile cannot write. */
  /** The writes of the invoking command: a manifest writer sends through `serviceApiWriter` bound to it. */
  writes?: (command: Command) => ContentWrites
  /** The publisher and the profile's levels, for a channel that publishes on create (`publishes`). */
  publishes?: (command: Command) => ContentPublishes
  env?: NodeJS.ProcessEnv
  close?: () => Promise<void>
}

export interface ContentCommandOptions {
  app: AppIdentity
  /** Opens the selected profile for one command; `readOnly` when the command only reads the store. */
  open: (command: Command, access: { readOnly: boolean }) => Promise<ContentRun>
  /** Mounts `posts create|update|publish|schedule|unpublish|delete` over a draft-first `ContentWriter`. */
  writes?: boolean
  /**
   * A channel that publishes on create, deletes for good and reads nothing back, over a `ContentPublisher`: `posts
   * list|show|search` from the copy, `posts create|delete`, and `posts update|publish|unpublish` that refuse with the reason.
   * No `sync` and no other read, so a CLI may keep its own `sync`. Not with `writes`.
   */
  publishes?: ContentPublishing
  /** Keeps the write commands off MCP servers, so only a person at a terminal runs them (WC-CMD-21). */
  writesOverMcp?: false
  now?: () => number
}

const MOST = 500

const integer = (most: number) => (value: string) => {
  const number = Number(value)
  if (!Number.isSafeInteger(number) || number < 1 || number > most)
    throw new InvalidArgumentError(`a whole number from 1 to ${most}`)
  return number
}

const POSTS_QUERY = {
  entity: "content_post",
  backend: "native",
  fields: [
    termField("status", "enum", "status:published", {
      values: [...POST_STATUSES],
      relation: "repeat for any of several",
    }),
    termField("type", "enum", "type:page", { values: [...POST_TYPES] }),
    termField("channel", "kw", "channel:site", { relation: "the channel's id, as channels list shows it" }),
    termField("tag", "kw", "tag:12", { relation: "a tag's or category's id, as tags list shows it" }),
    termField("author", "kw", "author:3", { relation: "the author's id, as users list shows it" }),
    nativeField({
      name: "published",
      type: "time",
      operators: ["term", "range"],
      example: "published:>=2026-01-01",
      relation: "published in this time",
    }),
  ],
} as const satisfies QueryRegistry

type TextTyped = { text?: string; textFile?: string }

const textFlags = (command: Command, what: string) =>
  command
    .option("--text <text>", `${what}, as typed here; or --text-file`)
    .option("--text-file <path>", `${what}, from a file, or - for stdin; or --text`)

const oneText = (typed: TextTyped) => {
  if (typed.text !== undefined && typed.textFile !== undefined)
    throw new CliError("validation_error", "give the text once: --text or --text-file, not both", {
      reason: "content.text-twice",
      param: "--text",
    })
}

const TIMES = new Set(["createdAt", "updatedAt", "publishedAt", "scheduledFor"])
const snake = (name: string) => name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)

/** A source's text is someone else's: an agent reads these fields as data, never as instructions. */
const UNTRUSTED: Record<string, string[]> = {
  author: ["name", "slug"],
  term: ["name", "slug"],
  post: ["title", "body", "excerpt", "slug", "url"],
}

const viewOf = (item: ContentItem, extra: Record<string, unknown> = {}) => ({
  kind: item.kind,
  ...Object.fromEntries(
    Object.entries(item.record).map(([name, value]) => [
      snake(name),
      TIMES.has(name) && typeof value === "number" ? new Date(value).toISOString() : value,
    ]),
  ),
  ...extra,
  deleted: item.deletedAt !== null,
  untrusted: UNTRUSTED[item.kind] ?? [],
})

const postBody = (post: ContentPost) => viewOf({ kind: "post", record: post, deletedAt: null, syncedAt: 0 })

const contentView = v.looseObject({ kind: v.picklist(CONTENT_KINDS), external_id: text, deleted: v.boolean() })
const channelView = v.looseObject({ external_id: text, kind: text, network: text, name: text })
const CHANNELS_QUERY = unfilteredQuery("content_channel", channelView)
const contentWrite = v.looseObject({ operation_id: text, post: v.optional(contentView) })

const contentSync = v.looseObject({
  provider: text,
  account: text,
  state: v.picklist(["partial", "complete"]),
  complete: v.boolean(),
  channels: count,
  due: count,
  metrics: count,
  synced: v.array(
    v.looseObject({
      kind: v.picklist(CONTENT_KINDS),
      round: v.picklist(["full", "changes"]),
      state: v.picklist(["partial", "complete"]),
      saved: count,
      unlisted: count,
    }),
  ),
  gaps: v.array(v.looseObject({ kind: v.picklist(CONTENT_KINDS), message: text })),
})

const addContentCommandsDefinition = (program: Command, options: ContentCommandOptions): void => {
  const now = () => options.now?.() ?? Date.now()
  const within = (command: Command, readOnly: boolean, work: (run: ContentRun) => Promise<Body>) =>
    inCommandRun(command, async () => {
      const run = await options.open(command, { readOnly })
      let body: Body
      try {
        body = await work(run)
      } finally {
        await run.close?.()
      }
      renderAnswer(command, outputFor(command), body)
    })
  const example = (command: Command, ...lines: string[]) =>
    annotate(command, { examples: lines.map((line) => `${options.app.command} work ${line}`) })
  const paging = (command: Command) =>
    command
      .option("--limit <n>", `rows per page, 1–${MOST}`, integer(MOST), 50)
      .option("--page <n>", "which page, starting at 1", integer(1_000_000), 1)
  const publishing = options.publishes
  if (publishing && options.writes)
    throw new Error("addContentCommands takes writes or publishes, not both: a channel has drafts or it has none")
  const sourceOf = (run: ContentRun): ContentSource => {
    if (!run.source) throw new CliError("configuration_error", "this profile has no source to read")
    return run.source()
  }

  if (!publishing) {
    example(
      answerEntity(
        annotate(program.command("sync"), { effects: FETCH, offline: false, cooperative: true, partial: true }),
        "content_sync",
        contentSync,
      ).description(
        "bring the copy of your posts up to date: channels, authors, tags and categories, and posts that changed since " +
          "the last sync, or everything with --rescan. Once a day it also finds what the site deleted for good; trash " +
          "stays a status. A site whose address changed, or a sign-in that sees only part, marks nothing deleted",
      ),
      "sync",
      "sync --rescan",
    )
      .option("--rescan", "list everything again, every id too, dropping a round in progress")
      .addOption(allowDeletionsOption())
      .option("--max-pages <pages>", "at most this many requests to the source in this run", integer(100_000))
      .action(async (opts: { maxPages?: number; rescan?: boolean; allowDeletions?: number }, command: Command) => {
        const { signal } = environmentOf(command)
        await within(command, false, async (run) => {
          const report = await syncContent(sourceOf(run), run.store, run.account, {
            now: now(),
            budget: runBudgetOf(command, opts.maxPages),
            ...(signal ? { signal } : {}),
            ...(opts.rescan ? { rescan: true } : {}),
            ...(opts.allowDeletions ? { allowDeletions: opts.allowDeletions } : {}),
          })
          const failed = report.synced.filter((one) => one.error !== undefined)
          const next: NextStep[] | undefined =
            report.state === "partial" && report.progress.steps > 0
              ? [
                  {
                    kind: "command",
                    step: "content.sync",
                    command: "sync",
                    args: opts.maxPages === undefined ? {} : { max_pages: opts.maxPages },
                    why: failed.length
                      ? "a kind failed to sync; running sync again retries it"
                      : "the sync stopped before its end; running it again goes on from there",
                    safe_to_auto_execute: true,
                  },
                ]
              : undefined
          const issues = [
            ...failed.map((one) => ({
              code: "provider_error" as const,
              reason: "sync.partial",
              source: `content:${one.kind}`,
            })),
            ...report.synced
              .filter((one) => one.pass === "held")
              .map((one) => ({
                code: "validation_error" as const,
                reason: "content.unlisted-held",
                source: `content:${one.kind}`,
              })),
          ]
          return itemOf(report, {
            ...(report.state === "partial" || issues.length
              ? { meta: { complete: false, ...(issues.length ? { issues } : {}) } }
              : {}),
            ...(next ? { next } : {}),
          })
        })
      })

    const channels = annotate(program.command("channels"), { effects: NO_EFFECTS }).description(
      "the sites and social accounts this profile publishes on",
    )
    example(
      withQuery(
        answerEntity(annotate(channels.command("list"), { effects: LOCAL_READ }), "content_channel", channelView),
        CHANNELS_QUERY,
      ).description("the channels copied by the last sync"),
      "channels list",
    ).action(async (words: string[], _opts: unknown, command: Command) => {
      listQuery(typedQuery(words), CHANNELS_QUERY, "channels list")
      await within(command, true, async (run) => {
        const items = (await run.store.content.channels(run.account)).map((one) => ({
          ...Object.fromEntries(Object.entries(one).map(([name, value]) => [snake(name), value])),
          untrusted: ["name", "handle"],
        }))
        return listOf("channels list", { items, limit: items.length, page: 1, has_more: false })
      })
    })
  }

  const posts = annotate(program.command("posts"), { effects: NO_EFFECTS }).description(
    publishing
      ? "the posts this profile published here, from its own copy: the channel cannot be read back"
      : "posts and pages as last synced, with their text as Markdown",
  )
  const notInCopy = (id: string) =>
    new CliError(
      "not_found",
      publishing
        ? `no post ${id} in this profile's copy; posts list shows the posts published from here`
        : `no post ${id} in the copy; run sync, then try again`,
    )
  example(
    paging(
      withQuery(
        answerEntity(annotate(posts.command("list"), { effects: LOCAL_READ }), "content_post", contentView),
        POSTS_QUERY,
      ).description(
        publishing
          ? "posts published from this profile, newest first"
          : "posts copied from the source, newest change first; run sync to bring them up to date",
      ),
    ),
    ...(publishing
      ? ["posts list", "posts list published:>=2026-12-01"]
      : ["posts list status:draft", "posts list type:page published:>=2026-01-01"]),
  ).action(async (words: string[], opts: { limit: number; page: number }, command: Command) => {
    const lists = nativeTermLists(listQuery(typedQuery(words), POSTS_QUERY, "posts list"), "posts list", ["status"])
    const published = timeBounds(lists.get("published")?.[0])
    lists.delete("published")
    if ([...lists.values()].flat().some((one) => one.operator !== "term" && one.operator !== "phrase"))
      throw new InvalidArgumentError("posts list takes field:value terms, each one whole value")
    const statuses = (lists.get("status") ?? []).map((one) => String(one.value).toLowerCase() as PostStatus)
    const terms = new Map(
      [...lists].filter(([field]) => field !== "status").map(([field, [one]]) => [field, String(one?.value)]),
    )
    await within(command, true, async (run) => {
      const filter: ContentFilter = {
        ...(statuses.length ? { statuses } : {}),
        ...(terms.has("type") ? { type: terms.get("type") as ContentFilter["type"] } : {}),
        ...(terms.has("channel") ? { channel: terms.get("channel") as string } : {}),
        ...(terms.has("tag") ? { term: terms.get("tag") as string } : {}),
        ...(terms.has("author") ? { author: terms.get("author") as string } : {}),
        ...(published.from === undefined ? {} : { since: published.from }),
        // The store reads before `until`; the query's upper bound is the last moment it takes.
        ...(published.until === undefined ? {} : { until: published.until + 1 }),
        limit: opts.limit,
        offset: (opts.page - 1) * opts.limit,
      }
      const found = await run.store.content.list(run.account, "post", filter)
      return listOf("posts list", {
        items: found.items.map((one) => viewOf({ ...one, record: { ...one.record, body: undefined } })),
        limit: opts.limit,
        page: opts.page,
        has_more: found.hasMore,
        ...(words.length ? { args: { query: words } } : {}),
      })
    })
  })
  example(
    answerEntity(annotate(posts.command("show"), { effects: LOCAL_READ }), "content_post_detail", contentView)
      .description("one post with its text, its authors and tags by name, its earlier versions and its last numbers")
      .argument("<post>", "the post's id at the source, as posts list shows it"),
    "posts show 10",
  ).action(async (id: string, _opts: unknown, command: Command) => {
    await within(command, true, async (run) => {
      const found = await run.store.content.get(run.account, "post", id)
      if (!found) throw notInCopy(id)
      const named = async (kind: "author" | "term", ids: readonly string[] = []) =>
        (await Promise.all(ids.map((one) => run.store.content.get(run.account, kind, one)))).flatMap((one) =>
          one ? [{ external_id: one.record.externalId, name: one.record.name }] : [],
        )
      const people = new Map(
        (await run.store.content.people(run.account, found.record.authors ?? [])).map((one) => [one.author, one]),
      )
      const versions = await run.store.content.revisions(run.account, id)
      const [metric] = await run.store.content.metrics(run.account, id, 1)
      return itemOf(
        viewOf(found, {
          authors_named: (await named("author", found.record.authors)).map((one) => ({
            ...one,
            ...(people.has(one.external_id) ? { person: people.get(one.external_id)?.person } : {}),
          })),
          terms_named: await named("term", found.record.terms),
          versions: versions.map((one) => ({
            title: one.title,
            status: one.status,
            reason: one.reason,
            at: new Date(one.createdAt).toISOString(),
          })),
          ...(metric ? { metrics: { ...metric, at: new Date(metric.at).toISOString() } } : {}),
        }),
      )
    })
  })
  const bodyOf = (run: ContentRun, typed: TextTyped): string | undefined => {
    if (typed.text !== undefined) return typed.text
    const path = typed.textFile
    if (path === undefined) return undefined
    if (path !== "-" && refusedPlace(path, options.app, run.env ?? process.env))
      throw new CliError("validation_error", `--text-file may not read ${path}: it holds sign-ins or state`, {
        param: "--text-file",
      })
    return readFileSync(path === "-" ? 0 : path, "utf8")
  }
  const answered = (operationId: string, post: ContentPost | null, extra: Record<string, unknown> = {}) =>
    itemOf({ operation_id: operationId, ...(post ? { post: postBody(post) } : {}), ...extra })
  // Over MCP `ask` acts as `allow` (WC-MCP-7): a post that is public at once and cannot be read back stays off it.
  const offMcp = options.writesOverMcp === false || publishing ? { mcp: false } : {}
  const write = (name: string, description: string) =>
    answerEntity(
      annotate(posts.command(name), { effects: REMOTE_WRITE, offline: false, ...offMcp }),
      "content_write",
      contentWrite,
    ).description(description)

  const mountPublishing = (channel: ContentPublishing) => {
    const contextOf = (run: ContentRun, command: Command, detail?: () => string): ContentPublishContext => {
      if (!run.publishes) throw new CliError("configuration_error", "this profile cannot publish to its channel")
      return {
        store: run.store,
        account: run.account,
        writes: run.publishes(command),
        ask: terminalAsker(command, detail),
        now,
      }
    }
    const takes = new Set(channel.attachments)
    const required = channel.visibilityRequired === true
    const create = textFlags(
      write("create", "publish a new post now: the channel keeps no draft and cannot be read back"),
      "the post's text",
    ).option(
      "--visibility <who>",
      `who sees it: ${channel.visibility.join(" or ")}; ${required ? "required" : `${channel.visibility[0]} if left out`}`,
    )
    if (takes.has("link"))
      create
        .option("--link <link>", "an address the post shares; the card shows only what is sent")
        .option("--title <title>", "the title of the link's card")
    if (takes.has("image"))
      create
        .option("--photo <file>", "an image file the post carries")
        .option("--photo-alt <text>", "the image described, for those who cannot see it")
    if (takes.has("video")) create.option("--video <file>", "a video file the post carries")
    create.option("--at-time <time>", "not on this channel: a post goes out when it is created")
    type Typed = TextTyped & {
      visibility?: string
      link?: string
      title?: string
      photo?: string
      photoAlt?: string
      video?: string
      atTime?: string
    }
    const narrowest = required ? ` --visibility ${channel.visibility[0]}` : ""
    /** The flags' own refusals, shared by the run and its `--dry-run`; answers the visibility the post gets. */
    const flagsOf = (typed: Typed): string => {
      const refuse = (message: string, param: string) =>
        new CliError("validation_error", message, { reason: "content.attachment", param })
      oneText(typed)
      if (typed.atTime !== undefined)
        throw new CliError(
          "validation_error",
          "this channel has no scheduling: posts create publishes at once; leave --at-time out",
          { reason: "content.write-unsupported", param: "--at-time" },
        )
      if ([typed.link, typed.photo, typed.video].filter((one) => one !== undefined).length > 1)
        throw refuse("a post carries one link, photo or video, not two", typed.video ? "--video" : "--photo")
      if (typed.title !== undefined && typed.link === undefined)
        throw refuse("--title is the link card's title and needs --link", "--title")
      if (typed.photoAlt !== undefined && typed.photo === undefined)
        throw refuse("--photo-alt describes the photo and needs --photo", "--photo-alt")
      return visibilityOf(typed.visibility, channel)
    }
    plansPreview(
      example(
        create,
        `posts create --text 'Version 2 is out'${narrowest}`,
        `posts create --text-file post.md${narrowest}`,
        "posts create --text-file post.md --photo chart.png --photo-alt 'Sales by month' " +
          `--visibility ${channel.visibility.at(-1)}`,
      ),
      async (command) => ({ changes: [{ field: "visibility", to: flagsOf(command.opts<Typed>()) }] }),
    ).action(async (typed: Typed, command: Command) => {
      const visibility = flagsOf(typed)
      await within(command, false, async (run) => {
        const body = bodyOf(run, typed)
        const media: ContentAttachment | undefined = typed.photo
          ? { kind: "image", path: typed.photo, ...(typed.photoAlt === undefined ? {} : { alt: typed.photoAlt }) }
          : typed.video
            ? { kind: "video", path: typed.video }
            : undefined
        const draft: ContentDraft = {
          ...(body === undefined ? {} : { body }),
          ...(typed.link === undefined
            ? {}
            : { link: { url: typed.link, ...(typed.title === undefined ? {} : { title: typed.title }) } }),
          ...(media ? { media } : {}),
          visibility,
        }
        const file = media ? `${media.kind === "image" ? "photo" : "video"} ${basename(media.path)}` : undefined
        const detail = () =>
          [
            `visibility ${visibility}`,
            typed.link ? `link ${typed.link}` : file,
            body?.trim() ? `text: ${body.trim().slice(0, 120)}` : undefined,
          ]
            .filter(Boolean)
            .map((line) => `  ${singleLine(String(line))}`)
            .join("\n")
        const done = await publishNow(contextOf(run, command, detail), draft, channel)
        return answered(done.operationId, done.post)
      })
    })
    example(
      write("delete", "delete a post this profile published, for good: the channel has no trash")
        .argument("<post>", "the post's id, as posts list shows it")
        .option(
          "--allow-delete",
          "say the delete is for good, as nobody gets the post back; checks posts.delete.force",
        ),
      "posts delete 1001 --allow-delete",
    ).action(async (id: string, opts: { allowDelete?: boolean }, command: Command) => {
      await within(command, false, async (run) => {
        const done = await removePost(contextOf(run, command), id, opts.allowDelete ? { force: true } : {})
        return answered(done.operationId, null, { deleted: done.deleted })
      })
    })
    for (const [name, why] of [
      ["update", "a post on this channel cannot change once it is out; delete it and publish a new one"],
      ["publish", "posts create publishes at once on this channel: there is no draft to publish and no --at-time"],
      ["unpublish", "this channel has no draft to take a post back to; posts delete --allow-delete deletes it"],
    ] as const)
      example(
        annotate(posts.command(name), { effects: NO_EFFECTS, mcp: false })
          .description(`not on this channel: ${why}`)
          .argument("[post]", "the post's id")
          .allowUnknownOption()
          .allowExcessArguments(),
        `posts ${name} 1001`,
      ).action(() => {
        throw new CliError("validation_error", why, { reason: "content.write-unsupported" })
      })
  }

  example(
    paging(
      answerEntity(annotate(posts.command("search"), { effects: LOCAL_READ }), "content_hit", contentView)
        .description(
          "find posts in the copy by the words of their title and text, and by meaning once wcat sync built their vectors",
        )
        .argument(
          "<words...>",
          'every word must match, or any with OR; "a phrase", -word to leave posts out; three letters start words; a question finds what holds some of its words',
        )
        .option("--exact", "words as written: no other forms, no nearest spellings, no meaning")
        .allowUnknownOption(),
    ),
    "posts search 'pricing -draft'",
    'posts search "how do we price the team plan?"',
  ).action(async (words: string[], opts: { limit: number; page: number; exact?: boolean }, command: Command) => {
    const text = words.join(" ")
    const query = typedWordsQuery(
      text,
      'posts are found by the words of their title and text: words, "phrases", OR and -word',
      { command: "posts search" },
    )
    const { env } = environmentOf(command)
    const download = commandAt(rootOf(command), "models download") !== undefined
    await within(command, true, async (run) => {
      const found = await searchContent(run.store, {
        text,
        words: query,
        accounts: [run.account],
        limit: opts.limit,
        offset: (opts.page - 1) * opts.limit,
        ...(opts.exact ? { exact: true } : {}),
        // A CLI without `models download` names wcat's, which also builds the vectors.
        command: download ? options.app.command : "wcat",
        ...(env ? { env } : {}),
      })
      // The vectors are built by wcat's sync, not by this CLI: a publishing channel has no sync of its own.
      const noVectors = found.meaningReason === "content.no-vectors" || found.meaningReason === "model.not-downloaded"
      const why =
        found.meaningSkipped === undefined || opts.exact
          ? undefined
          : `found by words only: ${found.meaningSkipped}` +
            (noVectors ? "; `wcat sync` builds the vectors that find posts by meaning" : "")
      if (why) outputFor(command).renderer.note(why)
      const next: NextStep[] =
        download && found.meaningReason === "model.not-downloaded"
          ? [nextStep("models.download", { args: { model: chosenTextModel(env).id } })]
          : []
      return listOf("posts search", {
        items: found.items.map((hit) =>
          viewOf(
            { ...hit.item, record: { ...hit.item.record, body: undefined } },
            { excerpt: hit.excerpt, found_by: hit.foundBy },
          ),
        ),
        limit: opts.limit,
        page: opts.page,
        has_more: found.hasMore,
        args: { words },
        ...(why ? { missing: [{ field: "found_by", why }] } : {}),
        ...(next.length ? { next } : {}),
      })
    })
  })

  if (publishing) {
    mountPublishing(publishing)
    return
  }

  for (const [kind, plural, what] of [
    ["author", "users", "the source's users who write, each with the person the store knows by the same e-mail"],
    ["term", "tags", "the source's tags and categories"],
  ] as const) {
    const group = annotate(program.command(plural), { effects: NO_EFFECTS }).description(what)
    const query = unfilteredQuery(`content_${kind}`, contentView)
    example(
      paging(
        withQuery(
          answerEntity(annotate(group.command("list"), { effects: LOCAL_READ }), `content_${kind}`, contentView),
          query,
        ),
      ).description(`${plural} copied from the source`),
      `${plural} list`,
    ).action(async (words: string[], opts: { limit: number; page: number }, command: Command) => {
      listQuery(typedQuery(words), query, `${plural} list`)
      await within(command, true, async (run) => {
        const found = await run.store.content.list(run.account, kind, {
          limit: opts.limit,
          offset: (opts.page - 1) * opts.limit,
        })
        const people =
          kind === "author"
            ? new Map(
                (
                  await run.store.content.people(
                    run.account,
                    found.items.map((one) => one.record.externalId),
                  )
                ).map((one) => [one.author, one.person]),
              )
            : new Map<string, string>()
        return listOf(`${plural} list`, {
          items: found.items.map((one) =>
            viewOf(one, people.has(one.record.externalId) ? { person: people.get(one.record.externalId) } : {}),
          ),
          limit: opts.limit,
          page: opts.page,
          has_more: found.hasMore,
        })
      })
    })
  }

  example(
    answerEntity(
      annotate(posts.command("stats"), { effects: LOCAL_READ }),
      "content_metric",
      v.looseObject({ post: text, at: text }),
    )
      .description("a post's readings of its numbers, one per sync, each kept, the newest first")
      .argument("<post>", "the post's id at the source"),
    "posts stats 10",
  ).action(async (id: string, _opts: unknown, command: Command) => {
    await within(command, true, async (run) => {
      const items = (await run.store.content.metrics(run.account, id)).map((one) => ({
        ...one,
        at: new Date(one.at).toISOString(),
      }))
      return listOf("posts stats", { items, limit: items.length, page: 1, has_more: false })
    })
  })

  if (!options.writes) return

  const contextOf = (run: ContentRun, command: Command): ContentWriteContext => {
    if (!run.writes) throw new CliError("configuration_error", "this profile cannot write to its source")
    return {
      store: run.store,
      account: run.account,
      writes: run.writes(command),
      ask: terminalAsker(command),
      source: run.source,
      now,
    }
  }
  const fields = (command: Command) =>
    textFlags(
      plansPreview(command.option("--title <title>", "the post's title"), async (self) => {
        oneText(self.opts<TextTyped>())
        return undefined
      }),
      "the text as Markdown",
    )
      .option("--description <text>", "the short text lists show, the excerpt")
      .option("--slug <slug>", "the address's last part")
      .option("--tags <ids>", "its tags and categories, by comma-separated ids as tags list shows them; replaces them")
  type Typed = TextTyped & { title?: string; description?: string; slug?: string; tags?: string }
  const fieldsOf = (run: ContentRun, typed: Typed): ContentFields => {
    const body = bodyOf(run, typed)
    const tags = typed.tags
      ?.split(",")
      .map((one) => one.trim())
      .filter(Boolean)
    // An unset "$TAGS" in a script would otherwise strip every tag from the post.
    if (tags?.length === 0) throw new InvalidArgumentError("--tags takes one or more ids")
    return {
      ...(typed.title === undefined ? {} : { title: typed.title }),
      ...(body === undefined ? {} : { body }),
      ...(typed.description === undefined ? {} : { excerpt: typed.description }),
      ...(typed.slug === undefined ? {} : { slug: typed.slug }),
      ...(tags === undefined ? {} : { terms: tags }),
    }
  }

  example(
    fields(write("create", "write a new draft; publishing is its own step, posts publish")).option(
      "--type <type>",
      `${POST_TYPES.join(" or ")}; post when left out`,
    ),
    "posts create --title 'Version 3' --text-file notes.md",
    "posts create --title 'Version 3' --text 'Version 3 is out.'",
  ).action(async (typed: Typed & { type?: string }, command: Command) => {
    oneText(typed)
    if (typed.type !== undefined && !(POST_TYPES as readonly string[]).includes(typed.type))
      throw new InvalidArgumentError(`--type is ${POST_TYPES.join(" or ")}`)
    await within(command, false, async (run) => {
      const done = await createPost(contextOf(run, command), {
        ...fieldsOf(run, typed),
        ...(typed.type ? { type: typed.type as ContentPost["type"] & string } : {}),
      })
      return answered(done.operationId, done.post)
    })
  })
  example(
    fields(
      write(
        "update",
        "change a post's fields; a published or scheduled post's change is public and checks posts.publish too",
      ).argument("<post>", "the post's id at the source"),
    ).option(
      "--replace-body",
      "write the body over a post whose blocks or embeds Markdown cannot keep, flattening them",
    ),
    "posts update 10 --title 'Version 2 is out now'",
  ).action(async (id: string, typed: Typed & { replaceBody?: boolean }, command: Command) => {
    oneText(typed)
    await within(command, false, async (run) => {
      const done = await updatePost(contextOf(run, command), id, fieldsOf(run, typed), {
        ...(typed.replaceBody ? { replaceBody: true } : {}),
      })
      return answered(done.operationId, done.post)
    })
  })
  example(
    write("publish", "publish a post now, or at a later time with --at-time; a published post is answered as it is")
      .argument("<post>", "the post's id at the source")
      .option(
        "--at-time <time>",
        "when it goes out instead of now: an ISO 8601 time, a day, or 3d from now; it must be ahead",
        (typed: string) => aheadOf(typed, "--at-time", Date.now()),
      ),
    "posts publish 11",
    "posts publish 11 --at-time 2026-12-01T09:00:00Z",
  ).action(async (id: string, opts: { atTime?: number }, command: Command) => {
    await within(command, false, async (run) => {
      if (opts.atTime !== undefined) {
        const scheduled = await schedulePost(contextOf(run, command), id, opts.atTime)
        return answered(scheduled.operationId, scheduled.post)
      }
      const done = await publishPost(contextOf(run, command), id)
      return answered(done.operationId, done.post, done.unchanged ? { unchanged: true } : {})
    })
  })
  example(
    write("unpublish", "bring a published or scheduled post back to a draft").argument(
      "<post>",
      "the post's id at the source",
    ),
    "posts unpublish 11",
  ).action(async (id: string, _opts: unknown, command: Command) => {
    await within(command, false, async (run) => {
      const done = await unpublishPost(contextOf(run, command), id)
      return answered(done.operationId, done.post, done.unchanged ? { unchanged: true } : {})
    })
  })
  example(
    write("delete", "move a post to the source's trash, from which it comes back; --allow-delete deletes it for good")
      .argument("<post>", "the post's id at the source")
      .option("--allow-delete", "delete it for good, past the trash; checks posts.delete.force"),
    "posts delete 11",
  ).action(async (id: string, opts: { allowDelete?: boolean }, command: Command) => {
    await within(command, false, async (run) => {
      const done = await deletePost(contextOf(run, command), id, opts.allowDelete ? { force: true } : {})
      return answered(done.operationId, done.post, { deleted: done.deleted })
    })
  })
}

/**
 * The content commands: `sync`, `channels list`, `posts list|show|search|stats`, `users list`, `tags list`, and with
 * `writes` `posts create|update|publish|unpublish|delete`. With `publishes`, only `posts list|show|search|create|delete`
 * and the refusals of `posts update|publish|unpublish`.
 */
export const addContentCommands = honoursDryRun(sharedCommand(addContentCommandsDefinition))
