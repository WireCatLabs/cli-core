import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { syncCode } from "../code/sync.js"
import { exampleCodeRows, fakeCodeSource } from "../code/testing/index.js"
import { holdsKind, providerNamed } from "../domain/providers.js"
import { formatReference, parseReference } from "../domain/references.js"
import { type MessageStore, openStore } from "../store/store.js"
import { searchAll } from "./search-all.js"

const stores: MessageStore[] = []
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
})

const ME = { provider: "telegram", account: "100" }
const GITHUB = { provider: "github", account: "acme" }
const NOW = Date.UTC(2026, 0, 20, 12)

const synced = async (...accounts: { provider: string; account: string }[]) => {
  const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "code-search-")), "store.db") })
  stores.push(store)
  for (const account of accounts)
    await syncCode(fakeCodeSource({ repositories: exampleCodeRows() }), store, account, { now: NOW })
  return store
}

const found = async (store: MessageStore, words: string[], options: { accounts?: (typeof GITHUB)[] } = {}) =>
  (await store.code.find({ words, ...options })).items.map((hit) => [hit.kind, hit.externalId, hit.change?.number])

describe("store.code.find", () => {
  it("finds a change by its title, a review and a change comment by their bodies, and a release by its notes", async () => {
    const store = await synced(GITHUB)
    expect(await found(store, ["login"])).toEqual([["change", "pr-1", 1]])
    expect(await found(store, ["limit"])).toEqual([["review", "review-2", 2]])
    expect(await found(store, ["screenshot"])).toEqual([["comment", "comment-2", 4]])
    expect(await found(store, ["first", "release"])).toEqual([["release", "release-1", undefined]])
    const [hit] = (await store.code.find({ words: ["screenshots"] })).items
    expect(hit).toMatchObject({
      account: GITHUB,
      commentKind: "conversation",
      repository: { externalId: "repo-1", fullName: "acme/app", host: "github.com" },
      change: { externalId: "pr-4", number: 4, title: "Add a dark theme", status: "open" },
      author: "ana",
      excerpt: "Thanks, a screenshot would help.",
    })
  })

  it("merges the indexes' lists by rank, one kind never crowding out another", async () => {
    const store = await synced(GITHUB)
    const hits = (await store.code.find({ words: ["cache", "form", "theme"], anyWord: true })).items
    expect(hits.slice(0, 3).map(({ kind }) => kind)).toEqual(["change", "review", "comment"])
    expect(hits.map(({ kind, externalId }) => `${kind}:${externalId}`).sort()).toEqual([
      "change:pr-1",
      "change:pr-2",
      "change:pr-4",
      "comment:comment-1",
      "review:review-2",
    ])
  })

  it("leaves out a revision's comment, a deleted change with its reviews, and a repository out of scope", async () => {
    const store = await synced(GITHUB)
    expect(await found(store, ["default"])).toEqual([])
    await store.code.removeChange(GITHUB, "repo-1", "pr-2", NOW + 1)
    expect(await found(store, ["limit"])).toEqual([])
    expect(await found(store, ["second"])).toEqual([["change", "pr-10", 1]])
    await store.code.setStatus(GITHUB, "repo-1", "out-of-scope", NOW + 2)
    expect(await found(store, ["login"])).toEqual([])
    expect(await found(store, ["second"])).toEqual([["change", "pr-10", 1]])
  })

  it("reads only the accounts asked for", async () => {
    const store = await synced(GITHUB, { provider: "github", account: "other" })
    expect(await found(store, ["login"])).toHaveLength(2)
    expect(await found(store, ["login"], { accounts: [GITHUB] })).toEqual([["change", "pr-1", 1]])
    expect(await found(store, ["login"], { accounts: [{ provider: "github", account: "nobody" }] })).toEqual([])
  })

  it("finds a misspelt word by its nearest spelling, and none under exact", async () => {
    const store = await synced(GITHUB)
    await store.searchIndex.upkeep()
    expect(await found(store, ["screenshto"])).toEqual([["comment", "comment-2", 4]])
    expect((await store.code.find({ words: ["screenshto"], exact: true })).items).toEqual([])
  })
})

describe("the code lane of search all", () => {
  it("knows github as a code host whose code refs gthb opens", () => {
    expect(holdsKind("github", "code")).toBe(true)
    expect(providerNamed("github")?.opens).toMatchObject({ tracker: "issues show", code: "pulls show" })
  })

  it("finds pull requests, reviews, comments and releases, titled as people name a pull request", async () => {
    const store = await synced(GITHUB)
    const all = await searchAll(store, ME, { text: "login", limit: 10, source: "github" })
    expect(all.searched).toContain("code")
    expect(all.code).toEqual({ by: "words", meaningSkipped: expect.any(String) })
    expect(all.accounts).toContainEqual({ resource: "code", ...GITHUB })
    expect(all.items).toEqual([
      expect.objectContaining({
        kind: "change",
        ref: "code:github/acme/change/repo-1/pr-1",
        provider: "github",
        account: "acme",
        title: "acme/app#1 Add the login form",
        foundBy: ["words"],
        from: { name: "ana", ref: null },
      }),
    ])
    const kinds = async (text: string) =>
      (await searchAll(store, ME, { text, limit: 10, source: "github" })).items.map(({ kind, ref, title }) => [
        kind,
        ref,
        title,
      ])
    expect(await kinds("limit")).toEqual([
      ["review", "code:github/acme/review/repo-1/review-2", "acme/app#2 Fix the cache"],
    ])
    expect(await kinds("screenshot")).toEqual([
      ["code_comment", "code:github/acme/conversation-comment/repo-1/comment-2", "acme/app#4 Add a dark theme"],
    ])
    expect(await kinds("first release")).toEqual([
      ["release", "code:github/acme/release/repo-1/release-1", "acme/app Version 1.0"],
    ])
  })

  it("shows a change two sign-ins hold once, naming both accounts", async () => {
    const store = await synced(GITHUB, { provider: "github", account: "other" })
    const all = await searchAll(store, ME, { text: "login", limit: 10, only: ["code"] })
    expect(all.items.map((item) => ("accounts" in item ? item.accounts?.slice().sort() : undefined))).toEqual([
      ["acme", "other"],
    ])
  })

  it("skips the lane for a query naming a field no code record has", async () => {
    const store = await synced(GITHUB)
    const all = await searchAll(store, ME, { text: "from:ana login", limit: 10, only: ["code"] })
    expect(all.items).toEqual([])
    expect(all.skipped).toContainEqual(expect.objectContaining({ resource: "code", code: "validation_error" }))
  })
})

describe("code: refs", () => {
  it("spell a row by provider, account, kind, repository and id, and a repository by four parts", () => {
    for (const text of [
      "code:github/acme/change/repo-1/pr-1",
      "code:github/acme/line-comment/repo-1/comment%2F1",
      "code:github/acme/repository/repo-1",
    ])
      expect(formatReference(parseReference(text))).toBe(text)
    expect(parseReference("code:github/acme/repository/repo-1")).toEqual({
      type: "code",
      provider: "github",
      account: "acme",
      kind: "repository",
      repository: "repo-1",
      id: "repo-1",
    })
    for (const bad of ["code:github/acme/change/repo-1", "code:github/acme/issue/repo-1/1", "code:github/acme"])
      expect(() => parseReference(bad), bad).toThrow(/is not a reference/)
  })

  it("are summarised from the store, a review and a comment by their change, a deleted change as deleted", async () => {
    const store = await synced(GITHUB)
    const refs = [
      "code:github/acme/change/repo-1/pr-1",
      "code:github/acme/review/repo-1/review-2",
      "code:github/acme/line-comment/repo-1/comment-1",
      "code:github/acme/release/repo-1/release-1",
      "code:github/acme/repository/repo-2",
      "code:github/acme/change/repo-1/pr-99",
    ]
    await store.code.removeChange(GITHUB, "repo-1", "pr-1", NOW + 1)
    const summaries = await store.refs.summaries(refs)
    expect(refs.map((ref) => [summaries.get(ref)?.title ?? null, summaries.get(ref)?.state])).toEqual([
      ["acme/app#1 Add the login form", "deleted"],
      ["acme/app#2 Fix the cache", "available"],
      ["acme/app#1 Add the login form", "available"],
      ["acme/app Version 1.0", "available"],
      ["acme/lib", "available"],
      [null, "unavailable"],
    ])
    expect(summaries.get(refs[1] as string)).toMatchObject({ kind: "code", tool: "gthb", in: "GitHub" })
  })
})
