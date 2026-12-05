import { CliError } from "@wirecat/cli-base"
import type { ConditionalKey } from "../cli/permission-keys.js"
import type { ContentPost, PostType } from "../domain/content.js"
import type { Level, PermissionKey } from "../sends/permissions.js"

/** A post's fields as a write sends them; `null` clears one. The body is Markdown. */
export interface ContentFields {
  title?: string | null
  body?: string
  excerpt?: string | null
  slug?: string | null
  /** Terms' ids at the source; replaces the whole list. */
  terms?: string[]
}

/** A link a social post shares; the card shows only what is sent, as no channel here reads the page. */
export interface ContentLink {
  url: string
  title?: string
}

/** One file a social post carries, read from this computer by the channel's adapter. */
export interface ContentAttachment {
  kind: "image" | "video"
  path: string
  alt?: string
  /** The channel's id for the file once `prepare` uploaded it. */
  externalId?: string
}

/**
 * `link`, `media` and `visibility` are for a channel that publishes on create (`ContentPublisher`); a draft-first
 * writer is refused them, so none is dropped without a word.
 */
export type ContentDraft = ContentFields & {
  type?: PostType
  channel?: string
  link?: ContentLink
  media?: ContentAttachment
  /** One of the channel's own values (`ContentPublishing.visibility`). */
  visibility?: string
}

export interface ContentWriteOptions {
  /** Journaled before the call. */
  operationId: string
  /**
   * The keys the owner was asked about for this write, those at level `ask`: a writer over the `api` group does not
   * ask them again. A key at `allow` is not among them, and passing one would skip a question the owner set.
   */
  confirmed?: readonly PermissionKey[]
  /**
   * The version the copy holds. A source whose post has another one now refuses with `content.conflict`: someone
   * changed it since the last sync, and the write would overwrite that.
   */
  version?: string | null
}

/**
 * Writes to one content account. Each answers the whole post as the source holds it after the write, which the store
 * saves over its copy. None of them retries: a write whose answer was lost throws `outcome_unknown`.
 */
export interface ContentWriter {
  readonly provider: string
  /** Always a draft: publishing is its own step, with its own key. */
  createDraft(draft: ContentDraft, options: ContentWriteOptions): Promise<ContentPost>
  update(externalId: string, patch: ContentFields, options: ContentWriteOptions): Promise<ContentPost>
  /** A post already published answers as it is: a second publish never sends it out again. */
  publish(externalId: string, options: ContentWriteOptions): Promise<ContentPost>
  /** At a time in the future; a past time would publish at once. */
  schedule(externalId: string, at: number, options: ContentWriteOptions): Promise<ContentPost>
  /** Back to a draft. */
  unpublish(externalId: string, options: ContentWriteOptions): Promise<ContentPost>
  /** Into the source's trash, from which it comes back; `force` deletes it for good. */
  trash(externalId: string, options: ContentWriteOptions & { force?: boolean }): Promise<ContentPost | null>
}

/**
 * A social channel that publishes on create and deletes for good, and reads nothing back, as LinkedIn's member API:
 * no draft, no update, no schedule. Its copy holds only what `publish` answered. Neither method retries: the shared
 * write calls any answer lost after the request left `outcome_unknown`, since a resent create posts twice.
 */
export interface ContentPublisher {
  readonly provider: string
  /** Refuses a post the channel cannot take before the owner is asked: a link without the title its card needs. */
  check?(draft: ContentDraft): void
  /**
   * Uploads the file a post carries, after the owner said yes and before the create, and answers the draft `publish`
   * then takes (its `media.externalId` set). A failure here publishes nothing, so it is never `outcome_unknown`.
   */
  prepare?(draft: ContentDraft, options: ContentWriteOptions): Promise<ContentDraft>
  /**
   * Publishes now and answers the post as the copy keeps it: its new id, `published`, its visibility. A channel whose
   * terms limit what may be stored answers a label in `excerpt` and no `body`.
   */
  publish(draft: ContentDraft, options: ContentWriteOptions): Promise<ContentPost>
  /** Deletes for good. A post already gone answers as deleted: LinkedIn answers a second delete with 404. */
  remove(externalId: string, options: ContentWriteOptions): Promise<void>
}

/** What a channel that publishes on create takes (`addContentCommands({ publishes })`). */
export interface ContentPublishing {
  /**
   * Who may see a post, in the channel's words; the first is the default, so put the narrowest first. With
   * `visibilityRequired` there is no default.
   */
  visibility: readonly [string, ...string[]]
  /** No default: every `posts create` names its `--visibility`, so nobody posts to a circle they did not choose. */
  visibilityRequired?: true
  /** What a post may carry beside its text, one at most. */
  attachments: readonly ("link" | "image" | "video")[]
}

/** What a writer throws when the post changed at the source since the copy's version. */
export const contentConflict = (message = "the post changed at the source since the last sync") =>
  new CliError("validation_error", `${message}; sync and try again`, { reason: "content.conflict" })

/** The key publishing checks, the same the `api` group checks for a `status` that publishes (cli-core #3113). */
export const POSTS_PUBLISH_KEY: PermissionKey = "posts.publish"
/** Deleting for good, past the trash. */
export const POSTS_DELETE_FORCE_KEY: PermissionKey = "posts.delete.force"

/** The keys the content writes check beyond their command paths, for `commandPermissions({ extra })`. */
export const CONTENT_WRITE_KEYS: readonly PermissionKey[] = [POSTS_PUBLISH_KEY, POSTS_DELETE_FORCE_KEY]

/**
 * Built in, and only ever tightening (WC-PERM-7). Every write asks: a draft is not public, but publishing is, and the
 * owner chose `ask` for it too. A deletion for good asks as well.
 */
export const CONTENT_WRITE_DEFAULTS: Readonly<Record<PermissionKey, Level>> = {
  "posts.create": "ask",
  "posts.update": "ask",
  [POSTS_PUBLISH_KEY]: "ask",
  "posts.unpublish": "ask",
  "posts.delete": "ask",
  [POSTS_DELETE_FORCE_KEY]: "ask",
}

/**
 * Every key a content write command may check beyond its own path, for `commandPermissions({ alsoChecks })`, so its
 * `--dry-run` names each. On a channel that publishes on create, a create is public and a delete is for good, so
 * both keys are always checked.
 */
export const contentAlsoChecks = (
  path: readonly string[],
  options: { publishesOnCreate?: boolean } = {},
): readonly (PermissionKey | ConditionalKey)[] => {
  const [noun, command] = path
  if (path.length !== 2 || noun !== "posts") return []
  if (options.publishesOnCreate) {
    if (command === "create") return [POSTS_PUBLISH_KEY]
    if (command === "delete") return [POSTS_DELETE_FORCE_KEY]
    return []
  }
  if (command === "update") return [{ key: POSTS_PUBLISH_KEY, when: "the post is published or scheduled" }]
  if (command === "delete") return [{ key: POSTS_DELETE_FORCE_KEY, when: "--allow-delete" }]
  return []
}
