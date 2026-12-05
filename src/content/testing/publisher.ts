import { CliError } from "@wirecat/cli-base"
import type { ContentPost } from "../../domain/content.js"
import type { ContentDraft, ContentPublisher } from "../writer.js"

export interface FakeContentPublisherOptions {
  provider?: string
  clock?: () => number
}

export interface FakeContentPublisher {
  readonly publisher: ContentPublisher
  /** The posts out on the channel now, by id, as they were sent. */
  readonly posts: Map<string, ContentDraft>
  /** Each request that reached the channel, by verb: `upload`, `publish`, `remove`. */
  readonly requests: string[]
  /** The next publish goes out, and its answer is lost on the way back. */
  loseNextAnswer(): void
  /** The next request is answered with this HTTP status, and does nothing. */
  failNext(status: number): void
}

const LABEL = 80

/**
 * A channel that publishes on create, in memory, as LinkedIn's member posts behave: a file uploaded before the post,
 * no read, no draft, a delete for good that answers a post already gone as deleted, a link card that needs its title.
 * Its answer keeps an 80-character label, never the whole text.
 */
export const fakeContentPublisher = (options: FakeContentPublisherOptions = {}): FakeContentPublisher => {
  const provider = options.provider ?? "fake-social"
  const clock = options.clock ?? (() => Date.UTC(2026, 11, 5))
  const posts = new Map<string, ContentDraft>()
  const requests: string[] = []
  let made = 0
  let lose = false
  let failing: number | undefined
  const answered = (verb: string) => {
    requests.push(verb)
    const status = failing
    failing = undefined
    if (status !== undefined)
      throw new CliError(status >= 500 ? "provider_error" : "validation_error", `the channel answered ${status}`, {
        status,
      })
  }
  const publisher: ContentPublisher = {
    provider,
    check(draft) {
      if (draft.link && !draft.link.title)
        throw new CliError("validation_error", "a link's card needs its title: add --title", {
          reason: "content.attachment",
          param: "--title",
        })
    },
    async prepare(draft) {
      if (!draft.media) return draft
      answered("upload")
      return { ...draft, media: { ...draft.media, externalId: `${provider}-file-${requests.length}` } }
    },
    async publish(draft) {
      answered("publish")
      made += 1
      const externalId = `${provider}-${made}`
      posts.set(externalId, draft)
      if (lose) {
        lose = false
        throw new CliError("network_error", "the connection dropped before the answer came")
      }
      const label = draft.body?.trim().slice(0, LABEL)
      const post: ContentPost = {
        externalId,
        status: "published",
        publishedAt: clock(),
        createdAt: clock(),
        visibility: draft.visibility ?? null,
        ...(label ? { excerpt: label } : {}),
      }
      return post
    },
    async remove(externalId) {
      answered("remove")
      posts.delete(externalId)
    },
  }
  return {
    publisher,
    posts,
    requests,
    loseNextAnswer: () => {
      lose = true
    },
    failNext: (status) => {
      failing = status
    },
  }
}
