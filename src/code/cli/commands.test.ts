import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Command } from "commander"
import { afterEach, describe, expect, it } from "vitest"
import { provide } from "../../cli/context.js"
import type { AppIdentity } from "../../ports/app.js"
import { type MessageStore, openStore } from "../../store/store.js"
import { syncCode } from "../sync.js"
import { exampleCodeRows, fakeCodeSource } from "../testing/index.js"
import { addCodeCommands } from "./index.js"

const APP: AppIdentity = {
  command: "gthb",
  appName: "example-code-cli",
  envPrefix: "GTHB",
  description: "synthetic",
  version: "1.0.0",
}
const ACCOUNT = { provider: "github", account: "acme" }
const NOW = Date.UTC(2026, 0, 20, 12)

const opened: MessageStore[] = []
afterEach(async () => {
  for (const store of opened.splice(0)) await store.close()
})

type Answer = Record<string, unknown> & { items: Record<string, unknown>[]; item: Record<string, unknown> }

const setup = async (repositories = exampleCodeRows()) => {
  const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "code-cli-")), "store.db") })
  opened.push(store)
  await syncCode(fakeCodeSource({ repositories }), store, ACCOUNT, { now: NOW })
  return async (...args: string[]): Promise<Answer> => {
    let data = ""
    const root = new Command("gthb")
      .exitOverride()
      .configureOutput({ writeErr: () => undefined, writeOut: () => undefined })
      .option("--json")
    addCodeCommands(root, {
      app: APP,
      open: async () => ({ account: ACCOUNT, store }),
      words: { one: "pull request", many: "pulls" },
      revisions: { one: "commit", many: "commits" },
      releases: { one: "release", many: "releases" },
    })
    provide(root, { streams: { data: (text: string) => (data += text), diagnostic: () => {} } } as never)
    await root.parseAsync([...args, "--json"], { from: "user" })
    return JSON.parse(data) as Answer
  }
}

describe("code commands", () => {
  it("searches the account's pull requests, reviews, comments and releases by their words, with refs to open", async () => {
    const cli = await setup()
    const found = await cli("pulls", "search", "login")
    expect(found.items).toEqual([
      expect.objectContaining({
        kind: "change",
        ref: "code:github/acme/change/repo-1/pr-1",
        repository: "acme/app",
        number: 1,
        title: "Add the login form",
        status: "merged",
        author: "ana",
        found_by: ["words"],
      }),
    ])
    expect(found.items[0]?.untrusted).toEqual(expect.arrayContaining(["title", "excerpt"]))
    expect((await cli("pulls", "search", "screenshot")).items).toEqual([
      expect.objectContaining({
        kind: "comment",
        ref: "code:github/acme/conversation-comment/repo-1/comment-2",
        number: 4,
        title: "Add a dark theme",
      }),
    ])
    const paged = await cli("pulls", "search", "add", "--limit", "1")
    expect(paged.items).toHaveLength(1)
    expect(paged.page).toMatchObject({ has_more: true, next_page: 2 })
  })

  it("shows a pull request with its reviews and comments, by owner/name#number or by any ref on it", async () => {
    const cli = await setup()
    const shown = await cli("pulls", "show", "acme/app#1")
    expect(shown.item).toMatchObject({
      kind: "change",
      ref: "code:github/acme/change/repo-1/pr-1",
      repository: "acme/app",
      number: 1,
      title: "Add the login form",
      body: "Closes #7",
      status: "merged",
      author: "ana",
      reviews: [expect.objectContaining({ external_id: "review-1", status: "approved", author: "ben" })],
      comments: [expect.objectContaining({ external_id: "comment-1", kind: "line", path: "src/login.ts", line: 12 })],
    })
    for (const ref of [
      "code:github/acme/change/repo-1/pr-1",
      "code:github/acme/review/repo-1/review-1",
      "code:github/acme/line-comment/repo-1/comment-1",
      "app#1",
    ])
      expect((await cli("pulls", "show", ref)).item, ref).toMatchObject({ number: 1, title: "Add the login form" })
  })

  it("shows a release by its ref, so every ref search prints opens", async () => {
    const cli = await setup()
    expect((await cli("pulls", "show", "code:github/acme/release/repo-1/release-1")).item).toMatchObject({
      kind: "release",
      repository: "acme/app",
      tag_name: "v1.0",
      name: "Version 1.0",
      body: "The first release.",
    })
  })

  it("lists pull requests newest change first, narrowed by repository, state, author and time", async () => {
    const cli = await setup()
    const numbers = async (...query: string[]) =>
      (await cli("pulls", "list", ...query)).items.map((one) => `${one.repository}#${one.number}`)
    expect(await numbers()).toEqual(["acme/app#4", "acme/app#3", "acme/app#2", "acme/app#1", "acme/lib#1"])
    expect(await numbers("state:open")).toEqual(["acme/app#4", "acme/lib#1"])
    expect(await numbers("state:open", "state:merged", "repo:lib")).toEqual(["acme/lib#1"])
    expect(await numbers("author:BEN")).toEqual(["acme/app#3", "acme/lib#1"])
    expect(await numbers('created<"2026-01-10T12:00:00Z"')).toEqual(["acme/app#2", "acme/app#1", "acme/lib#1"])
    expect(await numbers('updated:["2026-01-11T00:00:00Z" TO "2026-01-12T23:00:00Z"]')).toEqual([
      "acme/app#3",
      "acme/app#2",
    ])
    const merged = await cli("pulls", "list", 'merged>="2026-01-11T00:00:00Z"')
    expect(merged.items.map((one) => one.number)).toEqual([3, 2])
    expect(merged.meta).toMatchObject({ windows: { merged: { since: "2026-01-11T00:00:00.000Z" } } })
    expect(merged.items[0]).toMatchObject({
      kind: "change",
      ref: "code:github/acme/change/repo-1/pr-3",
      title: "Split the parser",
      status: "merged",
      author: "ben",
      merged_at: "2026-01-12T09:00:00.000Z",
    })
    const paged = await cli("pulls", "list", "--limit", "2", "--page", "2")
    expect(paged.items.map((one) => one.number)).toEqual([2, 1])
    expect(paged.page).toMatchObject({ has_more: true })
  })

  it("refuses an author or a repository the copy does not hold, naming what it holds", async () => {
    const cli = await setup()
    await expect(cli("pulls", "list", "author:nobody")).rejects.toThrow(/no author nobody in the copy/)
    await expect(cli("pulls", "list", 'repo:"acme/none"')).rejects.toThrow(/no repository acme\/none.*acme\/app/)
    await expect(cli("pulls", "list", "label:bug")).rejects.toThrow(/label/)
  })

  it("lists commits newest first, by repository, author, time and path, a pull request's by its files", async () => {
    const cli = await setup()
    const shas = async (...query: string[]) => (await cli("commits", "list", ...query)).items.map((one) => one.sha)
    const app = await cli("commits", "list", 'repo:"acme/app"', "--limit", "2")
    expect(app.items).toEqual([
      expect.objectContaining({
        kind: "revision",
        ref: "code:github/acme/revision/repo-1/c-agent",
        repository: "acme/app",
        title: "Explain the cache in the docs",
        author: "Synthetic ana",
        committed_at: "2026-01-14T09:00:00.000Z",
      }),
      expect.objectContaining({ sha: "c-revert" }),
    ])
    expect(await shas('repo:"acme/lib"')).toEqual(["l-two", "l-one"])
    expect(await shas('date>="2026-01-12T00:00:00Z"', "repo:app")).toEqual([
      "c-agent",
      "c-revert",
      "c-rebase-2",
      "c-rebase-1",
    ])
    expect(await shas("author:Ana@Example.com", "repo:lib")).toEqual(["l-two", "l-one"])
    expect(await shas("path:docs")).toEqual(["c-agent"])
    // c-login's own files say src/app.ts: its pull request's files do not count for it.
    expect(await shas('path:"src/login.ts"')).toEqual([])
    expect(await shas('path:"src/app"')).toEqual([])
  })

  it("matches a commit with no files of its own by the files of the pull request that holds it", async () => {
    const repositories = exampleCodeRows()
    const login = repositories[0]?.revisions.find((one) => one.externalId === "c-login")
    if (login) login.files = []
    const cli = await setup(repositories)
    const shas = async (...query: string[]) => (await cli("commits", "list", ...query)).items.map((one) => one.sha)
    expect(await shas('path:"src/login.ts"')).toEqual(["c-login"])
    expect(await shas('path:"src/"')).toContain("c-login")
  })

  it("says where a repository's history in the copy starts, and when it is not read to its end", async () => {
    const cli = await setup()
    expect((await cli("commits", "list", "repo:app")).missing).toEqual([
      { field: "items", why: "acme/app: the copy holds commits from 2025-12-21T12:00:00.000Z on" },
    ])
    expect((await cli("commits", "list", "repo:app", "date>=2026-01-01")).missing).toBeUndefined()
    const store = opened.at(-1) as MessageStore
    await store.code.floor(ACCOUNT, "repo-1", Date.UTC(2025, 0, 1))
    expect((await cli("commits", "list", "repo:app")).missing).toEqual([
      expect.objectContaining({
        field: "items",
        why: expect.stringMatching(/acme\/app: the history is still being read/),
      }),
    ])
  })

  it("lists releases newest first, with the ref pulls show opens", async () => {
    const cli = await setup()
    const found = await cli("releases", "list", 'repo:"acme/app"')
    expect(found.items).toEqual([
      expect.objectContaining({
        kind: "release",
        ref: "code:github/acme/release/repo-1/release-1",
        tag_name: "v1.0",
        name: "Version 1.0",
        author: "ana",
        published_at: "2026-01-11T12:00:00.000Z",
      }),
    ])
    expect((await cli("releases", "list", 'date>="2026-01-12T00:00:00Z"')).items).toEqual([])
  })

  it("leaves out the commits and releases lists a code host does not name", () => {
    const root = new Command("gthb")
    addCodeCommands(root, { app: APP, open: async () => ({}) as never, words: { one: "change", many: "changes" } })
    expect(root.commands.map((one) => one.name())).toEqual(["changes"])
    expect(root.commands[0]?.commands.map((one) => one.name())).toEqual(["search", "list", "show"])
  })

  it("refuses a ref of another kind, another provider, and a pull request the copy does not hold", async () => {
    const cli = await setup()
    await expect(cli("pulls", "show", "code:github/acme/revision/repo-1/c-login")).rejects.toThrow(/revision/)
    await expect(cli("pulls", "show", "code:gitlab/acme/change/repo-1/pr-1")).rejects.toThrow(/GitLab|gitlab/)
    await expect(cli("pulls", "show", "acme/app#99")).rejects.toThrow(/no pull request acme\/app#99/)
    await expect(cli("pulls", "show", "tracker:github/acme/issue/1")).rejects.toThrow(/names a tracker/)
  })
})
