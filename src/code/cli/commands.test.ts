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

const setup = async () => {
  const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "code-cli-")), "store.db") })
  opened.push(store)
  await syncCode(fakeCodeSource({ repositories: exampleCodeRows() }), store, ACCOUNT, { now: NOW })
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

  it("refuses a ref of another kind, another provider, and a pull request the copy does not hold", async () => {
    const cli = await setup()
    await expect(cli("pulls", "show", "code:github/acme/revision/repo-1/c-login")).rejects.toThrow(/revision/)
    await expect(cli("pulls", "show", "code:gitlab/acme/change/repo-1/pr-1")).rejects.toThrow(/GitLab|gitlab/)
    await expect(cli("pulls", "show", "acme/app#99")).rejects.toThrow(/no pull request acme\/app#99/)
    await expect(cli("pulls", "show", "tracker:github/acme/issue/1")).rejects.toThrow(/names a tracker/)
  })
})
