import assert from "node:assert/strict"
import { isCliError } from "@wirecat/cli-base"
import type { ContractCase } from "../../meetings/index.js"
import type { ContentLink, ContentPublisher, ContentPublishing } from "../writer.js"
import { mayHaveLanded } from "../writes.js"

/** One publisher over recorded or faked answers, fresh for each case. */
export interface ContentPublishFixture {
  publisher: ContentPublisher
  /** A visibility the channel offers. */
  visibility: string
  /** What the channel declares to `addContentCommands`: each of its visibilities is tried, not only `visibility`. */
  publishing?: ContentPublishing
  /** Synthetic files of each kind the channel takes; a kind left out is not tried. */
  files?: { image?: string; video?: string }
  /** A link the channel takes, when it takes links. */
  link?: ContentLink
  /** Makes the next publish go out and its answer be lost, as a dropped connection does. */
  loseNextAnswer: () => void
  /** Answers the next request with this HTTP status, as the channel's server would. */
  failNext: (status: number) => void
  /** How many requests reached the channel so far. */
  requests: () => number
}

let operations = 0
const operation = () => {
  operations += 1
  return { operationId: `contract-${Date.now()}-${operations}` }
}

const failure = async (act: () => Promise<unknown>): Promise<unknown> => {
  try {
    await act()
  } catch (error) {
    return error
  }
  assert.fail("expected the call to fail")
}

const BODY = "Example contract post: plain text, (brackets), #tag and @name stay text."

/**
 * What every channel that publishes on create does (`ContentPublisher`): run each case in the adapter's tests. A create
 * is sent once, and a failure after it left reads as a post that may be out (`mayHaveLanded`), which the shared write
 * answers `outcome_unknown`.
 */
export const contentPublishContract = (
  make: () => ContentPublishFixture | Promise<ContentPublishFixture>,
): ContractCase[] => [
  {
    name: "publish answers a published post with its new id and the visibility asked, in one request",
    async run() {
      const { publisher, visibility, requests } = await make()
      const before = requests()
      const post = await publisher.publish({ body: BODY, visibility }, operation())
      assert.ok(post.externalId, "a new id")
      assert.equal(post.status, "published")
      assert.equal(post.visibility, visibility)
      assert.equal(requests() - before, 1, "a text post is one request")
    },
  },
  {
    name: "each visibility the channel declares publishes as asked, as a channel that requires one has no fallback",
    async run() {
      const { publisher, publishing, visibility } = await make()
      for (const asked of publishing?.visibility ?? [visibility])
        assert.equal((await publisher.publish({ body: BODY, visibility: asked }, operation())).visibility, asked)
    },
  },
  {
    name: "a post carries each attachment the channel takes: a link, an image with its alt text, a video",
    async run() {
      const { publisher, visibility, files, link } = await make()
      const drafts = [
        ...(link ? [{ body: BODY, visibility, link }] : []),
        ...(files?.image
          ? [{ body: BODY, visibility, media: { kind: "image" as const, path: files.image, alt: "An example" } }]
          : []),
        ...(files?.video ? [{ body: BODY, visibility, media: { kind: "video" as const, path: files.video } }] : []),
      ]
      for (const draft of drafts) {
        publisher.check?.(draft)
        const ready = publisher.prepare ? await publisher.prepare(draft, operation()) : draft
        if (draft.media) assert.equal(ready.media?.path, draft.media.path, "prepare keeps the file it uploaded")
        assert.equal((await publisher.publish(ready, operation())).status, "published")
      }
    },
  },
  {
    name: "a file's upload fails before any post is created, so a retry cannot post twice",
    async run() {
      const { publisher, visibility, files, failNext, requests } = await make()
      const path = files?.image ?? files?.video
      if (!path) return
      assert.ok(publisher.prepare, "a channel that takes files uploads them in prepare, before the create")
      const kind = files?.image ? ("image" as const) : ("video" as const)
      failNext(503)
      const before = requests()
      const error = await failure(async () =>
        publisher.prepare?.({ body: BODY, visibility, media: { kind, path } }, operation()),
      )
      assert.ok(isCliError(error), "a CliError")
      assert.equal(requests() - before, 1, "the upload alone, no create")
    },
  },
  {
    name: "remove deletes for good, and a second remove of the same post answers as deleted",
    async run() {
      const { publisher, visibility } = await make()
      const post = await publisher.publish({ body: BODY, visibility }, operation())
      await publisher.remove(post.externalId, operation())
      await publisher.remove(post.externalId, operation())
    },
  },
  {
    name: "a lost answer fails after one request, never resent, and reads as a post that may be out",
    async run() {
      const { publisher, visibility, loseNextAnswer, requests } = await make()
      loseNextAnswer()
      const before = requests()
      const error = await failure(() => publisher.publish({ body: BODY, visibility }, operation()))
      assert.equal(requests() - before, 1, "one request, not a retry")
      assert.equal(mayHaveLanded(error), true)
    },
  },
  {
    name: "a 5xx on publish may have landed and is not resent; a 4xx refusal did not land",
    async run() {
      const { publisher, visibility, failNext, requests } = await make()
      failNext(503)
      const before = requests()
      const unknown = await failure(() => publisher.publish({ body: BODY, visibility }, operation()))
      assert.equal(requests() - before, 1, "one request, not a retry")
      assert.equal(mayHaveLanded(unknown), true)
      failNext(400)
      const refused = await failure(() => publisher.publish({ body: BODY, visibility }, operation()))
      assert.ok(isCliError(refused), "a CliError")
      assert.equal(mayHaveLanded(refused), false)
    },
  },
]
