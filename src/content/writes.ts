import { statSync } from "node:fs"
import { CliError, isCliError } from "@wirecat/cli-base"
import type { ContentPost } from "../domain/content.js"
import { afterWrite } from "../sends/after-write.js"
import type { Asker, SendGuard } from "../sends/guard.js"
import { guardedWrite } from "../sends/guarded.js"
import type { PermissionKey } from "../sends/permissions.js"
import { askedKeys, type ProfileWrites, profileWriteGuard } from "../sends/profile-writes.js"
import { newOperationId } from "../sends/send-id.js"
import { refusedPlace } from "../sends/upload.js"
import type { ContentItem } from "../store/sqlite/content.js"
import type { MessageStore } from "../store/store.js"
import type { AccountKey } from "../store/types.js"
import type { ContentSource } from "./source.js"
import {
  CONTENT_WRITE_DEFAULTS,
  type ContentDraft,
  type ContentFields,
  type ContentPublisher,
  type ContentPublishing,
  type ContentWriter,
  contentConflict,
  POSTS_DELETE_FORCE_KEY,
  POSTS_PUBLISH_KEY,
} from "./writer.js"

/** What a CLI hands the content writes for one profile. */
export interface ContentWrites extends ProfileWrites {
  writer: ContentWriter
}

export interface ContentWriteContext {
  store: MessageStore
  account: AccountKey
  writes: ContentWrites
  /** A terminal's question, or an agent's go-ahead. */
  ask: Asker
  /**
   * Reads the post again before a write, so the keys follow the source's status and not a stale copy: a scheduled post
   * whose time passed is published by any edit, and a copy may still call it scheduled.
   */
  source?: () => ContentSource
  now?: () => number
}

export interface ContentWritten {
  operationId: string
  post: ContentPost
  /** The write was not sent: the post already stood that way. */
  unchanged?: true
}

/** What a CLI hands the content writes of a channel that publishes on create, for one profile. */
export interface ContentPublishes extends ProfileWrites {
  publisher: ContentPublisher
}

export interface ContentPublishContext {
  store: MessageStore
  account: AccountKey
  writes: ContentPublishes
  ask: Asker
  now?: () => number
}

const PUBLIC = new Set(["published", "scheduled"])

type Guarded = { writes: ProfileWrites; ask: Asker }

const guardOf = (context: Guarded, extra: readonly PermissionKey[]): SendGuard =>
  profileWriteGuard(context.writes, context.ask, CONTENT_WRITE_DEFAULTS, extra)

const SYNC_FIRST = "sync and look at the post before writing again: a repeat may write it twice"

/** Checked and journaled once; a lost answer is `outcome_unknown`, and `next` says what to look at first. */
const written = async <T>(
  context: Guarded,
  key: PermissionKey,
  extra: PermissionKey[],
  operationId: string,
  act: (confirmed: readonly PermissionKey[]) => Promise<T>,
  next = SYNC_FIRST,
  prepare?: (confirmed: readonly PermissionKey[]) => Promise<void>,
): Promise<T> => {
  try {
    const asked = askedKeys(context.writes, CONTENT_WRITE_DEFAULTS, [key, ...extra])
    return await guardedWrite(
      guardOf(context, extra),
      { chatId: null, kind: "edit", key, operationId },
      () => act(asked),
      undefined,
      prepare && (() => prepare(asked)),
    )
  } catch (error) {
    if (!isCliError(error) || error.code !== "outcome_unknown") throw error
    throw new CliError("outcome_unknown", `${error.message} — ${next}`, {
      ...error.details,
      operation_id: operationId,
    })
  }
}

const REFUSED = new Set([
  "validation_error",
  "configuration_error",
  "authentication_error",
  "permission_error",
  "not_found",
  "rate_limited",
  "conflict",
  "confirmation_required",
])

/**
 * Whether a failed create may still have landed. Only a failure before the request left (`sent: false`) or a refusal
 * the channel answered (a 4xx but 408) proves it did not; a timeout, a dropped connection, a 5xx or an answer that
 * cannot be read may come after the post went out.
 */
export const mayHaveLanded = (error: unknown): boolean => {
  if (!isCliError(error)) return true
  if (error.details.sent === false) return false
  if (error.code === "outcome_unknown") return true
  const status = error.details.status
  if (typeof status === "number") return status >= 500 || status === 408
  return !REFUSED.has(error.code)
}

/**
 * The post as the copy holds it, read again from the source first when it can be: the keys then follow its status
 * there. A post changed at the source since the copy's version is refused, its new state kept for the owner to look at.
 */
type Copy = Pick<ContentWriteContext, "store" | "account" | "source" | "now">

const copyOf = async (context: Copy, externalId: string): Promise<ContentItem<"post">> => {
  const stored = await context.store.content.get(context.account, "post", externalId)
  if (context.source && stored?.deletedAt === null) {
    const now = context.now?.() ?? Date.now()
    const live = await context.source().get("post", externalId)
    if (live) await context.store.content.save(context.account, "post", [live], now)
    else await context.store.content.markDeleted(context.account, "post", externalId, now)
    const was = stored.record.version
    if (live && was != null && live.version != null && live.version !== was) throw contentConflict()
  }
  const found = await context.store.content.get(context.account, "post", externalId)
  if (!found || found.deletedAt !== null)
    throw new CliError("not_found", `no post ${externalId} in this profile's copy; run sync, then try again`)
  return found
}

/** The source's answer into the copy; what it replaced stays as a revision. */
const kept = (context: Copy, post: ContentPost, operationId: string, next?: string): Promise<ContentWritten> =>
  afterWrite(
    { operationId, made: `the source wrote post ${post.externalId}`, next, details: { external_id: post.externalId } },
    async () => {
      const now = context.now?.() ?? Date.now()
      await context.store.content.save(context.account, "post", [post], now, { reason: "write" })
      return { operationId, post }
    },
  )

const markedDeleted = (context: Copy, externalId: string, operationId: string): Promise<void> =>
  afterWrite(
    { operationId, made: `the source deleted post ${externalId}`, details: { external_id: externalId } },
    async () => {
      await context.store.content.markDeleted(context.account, "post", externalId, context.now?.() ?? Date.now())
    },
  )

const blank = (fields: ContentFields) => Object.values(fields).every((one) => one === undefined)

/** A new draft. Publishing is its own step. */
export const createPost = async (context: ContentWriteContext, draft: ContentDraft): Promise<ContentWritten> => {
  const social = (["link", "media", "visibility"] as const).filter((field) => draft[field] !== undefined)
  if (social.length)
    throw new CliError(
      "validation_error",
      `this source writes drafts and takes no ${social.join(", ")}; leave ${social.length > 1 ? "them" : "it"} out`,
      { reason: "content.write-unsupported" },
    )
  if (!draft.title?.trim() && !draft.body?.trim())
    throw new CliError("validation_error", "a new post needs a --title, or its text with --text or --text-file", {
      reason: "content.empty",
    })
  const operationId = newOperationId()
  const post = await written(context, "posts.create", [], operationId, (confirmed) =>
    context.writes.writer.createDraft(draft, { operationId, confirmed }),
  )
  return kept(context, post, operationId)
}

/**
 * Changes a post's fields. A change to a published or scheduled post is public, so it also checks `posts.publish`. A
 * body written over a post whose markup Markdown cannot keep needs `replaceBody`: it would flatten the blocks.
 */
export const updatePost = async (
  context: ContentWriteContext,
  externalId: string,
  fields: ContentFields,
  options: { replaceBody?: boolean } = {},
): Promise<ContentWritten> => {
  if (blank(fields))
    throw new CliError("validation_error", "nothing to change: name a field", { reason: "content.empty" })
  const copy = await copyOf(context, externalId)
  if (fields.body !== undefined && copy.record.lossy && !options.replaceBody)
    throw new CliError(
      "validation_error",
      `post ${externalId} holds blocks or embeds that Markdown cannot keep; writing its body would flatten them. ` +
        "Change only its title, excerpt or tags, or add --replace-body to replace the body anyway",
      { reason: "content.lossy-body", param: "--replace-body" },
    )
  const operationId = newOperationId()
  const extra = PUBLIC.has(copy.record.status) ? [POSTS_PUBLISH_KEY] : []
  const post = await written(context, "posts.update", extra, operationId, (confirmed) =>
    context.writes.writer.update(externalId, fields, { operationId, version: copy.record.version ?? null, confirmed }),
  )
  return kept(context, post, operationId)
}

/** Publishes now. A post the copy holds as published is answered as it is, and nothing is sent. */
export const publishPost = async (context: ContentWriteContext, externalId: string): Promise<ContentWritten> => {
  const copy = await copyOf(context, externalId)
  if (copy.record.status === "published") return { operationId: "", post: copy.record, unchanged: true }
  const operationId = newOperationId()
  const post = await written(context, POSTS_PUBLISH_KEY, [], operationId, (confirmed) =>
    context.writes.writer.publish(externalId, { operationId, version: copy.record.version ?? null, confirmed }),
  )
  return kept(context, post, operationId)
}

/** Publishes at `at`, which must be ahead: a source publishes a post dated in the past at once. */
export const schedulePost = async (
  context: ContentWriteContext,
  externalId: string,
  at: number,
): Promise<ContentWritten> => {
  const now = context.now?.() ?? Date.now()
  if (!Number.isFinite(at) || at <= now)
    throw new CliError(
      "validation_error",
      "--at-time is in the past, and the source would publish the post at once; give a later time, or leave " +
        "--at-time out to publish now",
      { reason: "content.schedule-past", param: "--at-time" },
    )
  const copy = await copyOf(context, externalId)
  if (copy.record.status === "published")
    throw new CliError("validation_error", `post ${externalId} is already published`, {
      reason: "content.already-published",
    })
  const operationId = newOperationId()
  const post = await written(context, POSTS_PUBLISH_KEY, [], operationId, (confirmed) =>
    context.writes.writer.schedule(externalId, at, { operationId, version: copy.record.version ?? null, confirmed }),
  )
  return kept(context, post, operationId)
}

export const unpublishPost = async (context: ContentWriteContext, externalId: string): Promise<ContentWritten> => {
  const copy = await copyOf(context, externalId)
  if (copy.record.status === "draft") return { operationId: "", post: copy.record, unchanged: true }
  const operationId = newOperationId()
  const post = await written(context, "posts.unpublish", [], operationId, (confirmed) =>
    context.writes.writer.unpublish(externalId, { operationId, version: copy.record.version ?? null, confirmed }),
  )
  return kept(context, post, operationId)
}

/** Into the trash; `force` deletes for good and checks its own key. The copy keeps the last text as a revision. */
export const deletePost = async (
  context: ContentWriteContext,
  externalId: string,
  options: { force?: boolean } = {},
): Promise<{ operationId: string; post: ContentPost | null; deleted: boolean }> => {
  const copy = await copyOf(context, externalId)
  const operationId = newOperationId()
  const post = await written(
    context,
    "posts.delete",
    options.force ? [POSTS_DELETE_FORCE_KEY] : [],
    operationId,
    (confirmed) =>
      context.writes.writer.trash(externalId, {
        operationId,
        confirmed,
        version: copy.record.version ?? null,
        ...(options.force ? { force: true } : {}),
      }),
  )
  if (post && !options.force) return { ...(await kept(context, post, operationId)), deleted: false }
  await markedDeleted(context, externalId, operationId)
  return { operationId, post: null, deleted: true }
}

const attachmentRefusal = (message: string, param: string) =>
  new CliError("validation_error", message, { reason: "content.attachment", param })

const checkFile = (context: ContentPublishContext, path: string, param: string): void => {
  if (refusedPlace(path, context.writes.app, context.writes.env ?? process.env))
    throw attachmentRefusal(`${param} may not read ${path}: it holds sign-ins or state`, param)
  let file = false
  try {
    file = statSync(path).isFile()
  } catch {}
  if (!file) throw attachmentRefusal(`${param} names no file to read: ${path}`, param)
}

const FLAGS = { link: "--link", image: "--photo", video: "--video" } as const

/** Who sees the post: the value asked, else the channel's default; refused when unknown or required and missing. */
export const visibilityOf = (asked: string | undefined, publishing: ContentPublishing): string => {
  const values = publishing.visibility.join(" or ")
  if (asked === undefined && publishing.visibilityRequired)
    throw new CliError("validation_error", `this channel has no default visibility: give --visibility ${values}`, {
      reason: "content.visibility",
      param: "--visibility",
      values: [...publishing.visibility],
    })
  const visibility = asked ?? publishing.visibility[0]
  if (!publishing.visibility.includes(visibility))
    throw new CliError("validation_error", `--visibility is ${values}`, {
      reason: "content.visibility",
      param: "--visibility",
      values: [...publishing.visibility],
    })
  return visibility
}

/** The draft as the channel takes it, its visibility filled in; refused here, before the owner is asked. */
const publishable = (
  context: ContentPublishContext,
  draft: ContentDraft,
  publishing: ContentPublishing,
): ContentDraft => {
  const { link, media } = draft
  if (!draft.body?.trim() && !link && !media)
    throw new CliError("validation_error", "a new post needs its text (--text or --text-file), a link or a file", {
      reason: "content.empty",
    })
  if (link && media) throw attachmentRefusal("a post carries one link, photo or video, not two", FLAGS[media.kind])
  const kind = link ? "link" : media?.kind
  if (kind && !publishing.attachments.includes(kind))
    throw new CliError("validation_error", `this channel takes no ${kind} in a post`, {
      reason: "content.write-unsupported",
      param: FLAGS[kind],
    })
  if (link && !URL.canParse(link.url)) throw attachmentRefusal(`--link is not an address: ${link.url}`, "--link")
  if (link && !/^https?:$/.test(new URL(link.url).protocol))
    throw attachmentRefusal("--link takes an http or https address", "--link")
  if (media?.alt !== undefined && media.kind !== "image")
    throw attachmentRefusal("only a photo takes a text for those who cannot see it", "--photo-alt")
  if (media) checkFile(context, media.path, FLAGS[media.kind])
  const ready = { ...draft, visibility: visibilityOf(draft.visibility, publishing) }
  context.writes.publisher.check?.(ready)
  return ready
}

const FEED_FIRST =
  "look at the channel's feed before posting again: this channel cannot be read back, and a repeat posts twice"

/**
 * Publishes a new post now, on a channel that has no draft (`ContentPublisher`). It checks `posts.create` and
 * `posts.publish`, as the post is public at once. It is sent once: an answer lost after the request left is
 * `outcome_unknown`, never sent again.
 */
export const publishNow = async (
  context: ContentPublishContext,
  draft: ContentDraft,
  publishing: ContentPublishing,
): Promise<ContentWritten> => {
  const { publisher } = context.writes
  let ready = publishable(context, draft, publishing)
  const operationId = newOperationId()
  const prepare = publisher.prepare
  const post = await written(
    context,
    "posts.create",
    [POSTS_PUBLISH_KEY],
    operationId,
    async (confirmed) => {
      try {
        return await publisher.publish(ready, { operationId, confirmed })
      } catch (error) {
        if (!mayHaveLanded(error) || (isCliError(error) && error.code === "outcome_unknown")) throw error
        const said = error instanceof Error ? error.message : String(error)
        throw new CliError("outcome_unknown", `the post may have gone out: ${said}`, {
          ...(isCliError(error) ? error.details : {}),
          retryable: false,
        })
      }
    },
    FEED_FIRST,
    prepare &&
      (async (confirmed) => {
        try {
          ready = await prepare.call(publisher, ready, { operationId, confirmed })
        } catch (error) {
          // An upload with no answer is unknown only for the file; the post itself never left.
          const said = error instanceof Error ? error.message : String(error)
          throw new CliError(
            isCliError(error) && error.code !== "outcome_unknown" ? error.code : "provider_error",
            isCliError(error) ? said : `the file was not uploaded, and nothing was posted: ${said}`,
            { ...(isCliError(error) ? error.details : {}), sent: false },
          )
        }
      }),
  )
  return kept(context, post, operationId, "the post is out — do not write it again; posts delete cannot find it here")
}

/**
 * Deletes a post this profile published, for good: the channel has no trash, so `force` must be given, and both
 * `posts.delete` and `posts.delete.force` are checked. The copy marks it deleted.
 */
export const removePost = async (
  context: ContentPublishContext,
  externalId: string,
  options: { force?: boolean } = {},
): Promise<{ operationId: string; deleted: true }> => {
  if (!options.force)
    throw new CliError(
      "validation_error",
      "this channel has no trash: a delete is for good and nobody gets the post back; add --allow-delete",
      { reason: "content.write-unsupported", param: "--allow-delete" },
    )
  await copyOf(context, externalId)
  const operationId = newOperationId()
  await written(
    context,
    "posts.delete",
    [POSTS_DELETE_FORCE_KEY],
    operationId,
    (confirmed) => context.writes.publisher.remove(externalId, { operationId, confirmed }),
    "run posts delete again: a post already gone answers as deleted",
  )
  await markedDeleted(context, externalId, operationId)
  return { operationId, deleted: true }
}
