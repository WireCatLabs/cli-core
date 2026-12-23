import { join } from "node:path"
import { afterEach, describe, it } from "vitest"
import { type MessageStore, openStore } from "../store/store.js"
import { type AfterWriteProbe, afterWriteContract, allowedProfile } from "../testing/after-write-contract.js"
import { syncContent } from "./sync.js"
import { exampleContentRows, fakeContentPublisher, fakeContentSource } from "./testing/index.js"
import {
  type ContentPublishContext,
  type ContentWriteContext,
  createPost,
  deletePost,
  publishNow,
  publishPost,
  removePost,
  schedulePost,
  unpublishPost,
  updatePost,
} from "./writes.js"

const HOUR = 3_600_000
const NOW = Date.UTC(2026, 9, 27, 9)

const opened: MessageStore[] = []
afterEach(async () => {
  for (const store of opened.splice(0)) await store.close()
})
const storeIn = async (home: string) => {
  const store = await openStore({ path: join(home, "store.db") })
  opened.push(store)
  return store
}
const ask = async () => {}

const BLOG = { provider: "fake-blog", account: "blog.example.com" }
const contentOver = async (probe: AfterWriteProbe) => {
  const verbs = ["create", "update", "publish", "unpublish", "delete", "delete.force"]
  const profile = allowedProfile(...verbs.map((verb) => `posts.${verb}`))
  const store = await storeIn(profile.home)
  await store.accounts.saveAccount(BLOG, { name: null })
  const source = fakeContentSource({ rows: exampleContentRows() })
  await syncContent(source, store, BLOG, { now: NOW })
  const channel = fakeContentPublisher()
  const shared = { store: probe.asked(store), account: BLOG, ask, now: () => NOW }
  const blog: ContentWriteContext = { ...shared, writes: { writer: probe.writer(source.writer), ...profile } }
  const social: ContentPublishContext = {
    ...shared,
    writes: { publisher: probe.writer(channel.publisher), ...profile },
  }
  const ids = (await store.content.list(BLOG, "post", { limit: 50, offset: 0 })).items.map(({ record }) => record)
  const idOf = (status: string) => ids.find((post) => post.status === status)?.externalId as string
  return { ...profile, blog, social, draft: idOf("draft"), published: idOf("published") }
}
type Content = Awaited<ReturnType<typeof contentOver>>

const PUBLISHING = { visibility: ["connections"], attachments: [] } as const
const CONTENT_WRITES: Record<string, (c: Content) => unknown> = {
  create: ({ blog }) => createPost(blog, { title: "Example" }),
  update: ({ blog, draft }) => updatePost(blog, draft, { title: "New" }),
  publish: ({ blog, draft }) => publishPost(blog, draft),
  schedule: ({ blog, draft }) => schedulePost(blog, draft, NOW + 90 * 24 * HOUR),
  unpublish: ({ blog, published }) => unpublishPost(blog, published),
  trash: ({ blog, draft }) => deletePost(blog, draft),
  "delete for good": ({ blog, draft }) => deletePost(blog, draft, { force: true }),
  "publish now": ({ social }) => publishNow(social, { body: "Example" }, PUBLISHING),
  "remove from the channel": ({ social, published }) => removePost(social, published, { force: true }),
}

describe("content writes", () => {
  for (const [write, act] of Object.entries(CONTENT_WRITES)) {
    const { name, run } = afterWriteContract(write, async (probe) => {
      const content = await contentOver(probe)
      return { act: async () => act(content), journal: content.journal }
    })
    it(name, run)
  }
})
