import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { MessageStore } from "../store/store.js"
import { openStore } from "../store/store.js"
import {
  contentPublishContract,
  contentSourceContract,
  contentSyncContract,
  contentWriteContract,
  exampleContentRows,
  fakeContentPublisher,
  fakeContentSource,
} from "./testing/index.js"

const ACCOUNT = { provider: "fake-blog", account: "blog.example.com" }
const opened: MessageStore[] = []
afterEach(async () => {
  for (const store of opened.splice(0)) await store.close()
})
const freshStore = async () => {
  const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "content-")), "wirecat.db") })
  opened.push(store)
  return store
}

describe("contentSourceContract over the fake blog", () => {
  for (const { name, run } of contentSourceContract(() => {
    const source = fakeContentSource({ rows: exampleContentRows(), metrics: { "10": { views: 3 } } })
    return {
      source,
      held: { author: ["1", "2"], term: ["tag-7", "cat-1"], post: ["10", "11", "12"] },
      deadCursor: { kind: "post", cursor: "not a time" },
      faults: {
        skewed: (ms) => source.skewed(ms),
        change: () => {
          source.touch("post", "11")
          return { kind: "post", id: "11" }
        },
        trash: () => {
          source.trashed("11")
          return "11"
        },
        remove: () => {
          source.remove("post", "12")
          return { kind: "post", id: "12" }
        },
      },
    }
  }))
    it(name, run)
})

describe("contentSyncContract over a fresh store", () => {
  for (const { name, run } of contentSyncContract(async () => ({ store: await freshStore(), account: ACCOUNT })))
    it(name, run)
})

describe("contentWriteContract over the fake blog", () => {
  for (const { name, run } of contentWriteContract(() => {
    const source = fakeContentSource({ rows: exampleContentRows() })
    return {
      writer: source.writer,
      loseNextAnswer: () => source.loseNextAnswer(),
      requests: () => source.requests.length,
      changeElsewhere: (id) => source.touch("post", id),
    }
  }))
    it(name, run)
})

describe("contentPublishContract over the fake social channel", () => {
  for (const { name, run } of contentPublishContract(() => {
    const folder = mkdtempSync(join(tmpdir(), "content-files-"))
    writeFileSync(join(folder, "a.png"), "not really a picture")
    writeFileSync(join(folder, "a.mp4"), "not really a video")
    const channel = fakeContentPublisher()
    return {
      publisher: channel.publisher,
      visibility: "connections",
      publishing: {
        visibility: ["connections", "public"],
        visibilityRequired: true,
        attachments: ["link", "image", "video"],
      },
      files: { image: join(folder, "a.png"), video: join(folder, "a.mp4") },
      link: { url: "https://example.com/post", title: "Example" },
      loseNextAnswer: () => channel.loseNextAnswer(),
      failNext: (status) => channel.failNext(status),
      requests: () => channel.requests.length,
    }
  }))
    it(name, run)
})

it("keeps the store free of posts until a sync", async () => {
  expect(await (await freshStore()).content.count(ACCOUNT, "post")).toBe(0)
})
