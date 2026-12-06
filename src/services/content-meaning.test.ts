import { mkdirSync, mkdtempSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { Command } from "commander"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { provide } from "../cli/context.js"
import { addContentCommands } from "../content/cli/index.js"
import type { ContentPost } from "../domain/content.js"
import type { TextModel } from "../embeddings/models.js"
import { openSqlite } from "../store/sqlite/open.js"
import { type MessageStore, openStore } from "../store/store.js"
import { embedContent } from "./content-meaning.js"
import { searchAll } from "./search-all.js"

const tiny: TextModel = {
  id: "e5-small",
  title: "the tiny fixture under the default model's name",
  languages: "test",
  licence: "none",
  dims: 4,
  maxTokens: 64,
  chunksPerSecond: 1,
  pooling: "mean",
  prefix: { query: "", passage: "" },
  onnx: "onnx/model.onnx",
  files: [{ name: "onnx/model.onnx", url: "", sha256: "", bytes: 318 }],
}

vi.mock("../embeddings/models.js", async (original) => {
  const real = await original<typeof import("../embeddings/models.js")>()
  return { ...real, textModel: (id: string) => (id === "e5-small" ? tiny : real.textModel(id)), meaningFloor: () => 0 }
})

const ME = { provider: "telegram", account: "100" }
const BLOG = { provider: "fake-blog", account: "site-1" }
const SOCIAL = { provider: "fake-social", account: "member-1" }
const NOW = Date.UTC(2026, 11, 5)
const opened: MessageStore[] = []

let models = ""
beforeEach(() => {
  models = mkdtempSync(join(tmpdir(), "models-"))
  vi.stubEnv("WIRECAT_STATE_DIR", models)
})
afterEach(async () => {
  vi.unstubAllEnvs()
  for (const store of opened.splice(0)) await store.close()
})

const download = () => {
  mkdirSync(join(models, "models", "text"), { recursive: true })
  symlinkSync(
    fileURLToPath(new URL("../embeddings/fixtures/tiny", import.meta.url)),
    join(models, "models", "text", "e5-small"),
  )
}

const post = (externalId: string, body: string, title: string | null = null): ContentPost => ({
  externalId,
  title,
  body,
  status: "published",
  publishedAt: NOW,
  updatedAt: NOW,
})

const contentStore = async (path = join(mkdtempSync(join(tmpdir(), "content-meaning-")), "store.db")) => {
  const store = await openStore({ path })
  opened.push(store)
  await store.content.save(BLOG, "post", [post("p1", "cat"), post("p2", "zebra", "zebra")], NOW)
  await store.content.save(SOCIAL, "post", [post("s1", "fish fish fish")], NOW)
  return store
}

const posts = (store: MessageStore, text: string, extra: Partial<Parameters<typeof searchAll>[2]> = {}) =>
  searchAll(store, ME, { text, limit: 10, only: ["posts"], ...extra })

const chunks = async (path: string) => {
  const { database } = await openSqlite(path)
  try {
    return Number(
      database.prepare("SELECT count(*) AS n FROM chunks WHERE chunkable_type = 'content_post'").get()?.n ?? 0,
    )
  } finally {
    database.close()
  }
}

describe("posts by meaning", () => {
  it("finds a post by a word of the same meaning in search all, and by words and meaning when a word matches", async () => {
    download()
    const store = await contentStore()
    expect(await embedContent(store, { threads: 1 })).toEqual({
      model: "e5-small",
      embedded: 3,
      left: false,
      remaining: 0,
    })

    const paraphrase = await posts(store, "kitten")
    expect(paraphrase.posts).toEqual({ by: "words and meaning" })
    expect(paraphrase.items[0]).toMatchObject({ ref: "content:fake-blog/site-1/post/p1", foundBy: ["meaning"] })

    const both = await posts(store, "cat")
    expect(both.items.find(({ ref }) => ref.endsWith("/post/p1"))?.foundBy).toEqual(["words", "meaning"])
  })

  it("says posts were found by words only while none has a vector, and nothing when no post is stored", async () => {
    download()
    const store = await contentStore()
    expect((await posts(store, "cat")).posts).toEqual({
      by: "words",
      meaningSkipped: "no post has vectors of e5-small yet, so only words were matched",
    })
    const empty = await openStore({ path: join(mkdtempSync(join(tmpdir(), "content-empty-")), "store.db") })
    opened.push(empty)
    expect((await posts(empty, "cat")).posts).toBeUndefined()
  })

  it("follows a post's text: a changed body is cut again, a deleted post loses its chunks", async () => {
    download()
    const path = join(mkdtempSync(join(tmpdir(), "content-meaning-")), "store.db")
    const store = await contentStore(path)
    await embedContent(store, { threads: 1 })
    expect(await chunks(path)).toBe(3)

    await store.content.save(BLOG, "post", [post("p1", "dog")], NOW + 1)
    expect(await embedContent(store, { threads: 1 })).toMatchObject({ embedded: 1, left: false })
    await store.content.markDeleted(BLOG, "post", "p2", NOW + 2)
    expect(await chunks(path)).toBe(2)
    expect((await posts(store, "zebra")).items.map(({ ref }) => ref)).not.toContain("content:fake-blog/site-1/post/p2")
  })

  it("embeds the posts stored before they had chunks, and stops before the deadline", async () => {
    download()
    const path = join(mkdtempSync(join(tmpdir(), "content-meaning-")), "store.db")
    const store = await contentStore(path)
    expect(await embedContent(store, { threads: 1, deadline: { endsAt: Date.now() + 1_000, ms: 45_000 } })).toEqual({
      model: "e5-small",
      embedded: 0,
      left: true,
      stopped: "deadline",
      remaining: 3,
    })
    const { database } = await openSqlite(path)
    database.exec("DELETE FROM chunks WHERE chunkable_type = 'content_post'")
    database.close()
    expect(await embedContent(store, { threads: 1 })).toMatchObject({ embedded: 3, left: false })
    expect(await chunks(path)).toBe(3)
  })

  const cliOf =
    (store: MessageStore) =>
    async (...args: string[]) => {
      let data = ""
      const root = new Command("social").exitOverride().option("--json")
      addContentCommands(root, {
        app: { command: "social", appName: "content-meaning", envPrefix: "SOCIAL", description: "", version: "1" },
        open: async () => ({ account: SOCIAL, store }),
        publishes: { visibility: ["connections"], attachments: [] },
        now: () => NOW,
      })
      provide(root, { streams: { data: (text: string) => (data += text), diagnostic: () => {} } } as never)
      await root.parseAsync([...args, "--json"], { from: "user" })
      return JSON.parse(data) as {
        items: { external_id: string; found_by: string[] }[]
        missing?: { field: string; why: string }[]
      }
    }

  it("gives a publishing channel posts search, by meaning once wcat sync built the vectors", async () => {
    download()
    const store = await contentStore()
    await store.content.save(SOCIAL, "post", [post("s2", "cat cat")], NOW)
    const search = cliOf(store)
    const before = await search("posts", "search", "kitten")
    expect(before.items).toEqual([])
    expect(before.missing).toEqual([
      { field: "found_by", why: expect.stringMatching(/^found by words only: no post has vectors.*`wcat sync`/) },
    ])

    await embedContent(store, { threads: 1 })
    const after = await search("posts", "search", "kitten")
    expect(after.items.map(({ external_id, found_by }) => [external_id, found_by])[0]).toEqual(["s2", ["meaning"]])
    expect(after.items.map(({ external_id }) => external_id)).not.toContain("p1")
    expect(after.missing).toBeUndefined()

    const exact = await search("posts", "search", "kitten", "--exact")
    expect(exact.items).toEqual([])
    expect(exact.missing).toBeUndefined()
  })
})
