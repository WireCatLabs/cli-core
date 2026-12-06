import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Command } from "commander"
import { afterEach, describe, expect, it } from "vitest"
import { provide } from "../../cli/context.js"
import { stepLine } from "../../cli/steps.js"
import { exampleCodeRows, fakeCodeSource } from "../../code/testing/index.js"
import type { AppIdentity } from "../../ports/app.js"
import { type MessageStore, openStore } from "../../store/store.js"
import { exampleTrackerRows, fakeTrackerSource } from "../testing/index.js"
import { addTrackerCommands } from "./index.js"

const APP: AppIdentity = {
  command: "tracker",
  appName: "example-tracker-cli",
  envPrefix: "TRACKER",
  description: "synthetic",
  version: "1.0.0",
}
const ACCOUNT = { provider: "fake-tracker", account: "workspace" }
const NOW = Date.UTC(2026, 10, 17)
const DAY = 86_400_000

const opened: MessageStore[] = []
afterEach(async () => {
  for (const store of opened.splice(0)) await store.close()
})

type Answer = Record<string, unknown> & { items: Record<string, unknown>[]; item: Record<string, unknown> }

/** The Linear-like example, plus two GitHub-shaped repositories whose issue numbers meet, and one pull request. */
const setup = async () => {
  const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "tracker-frictions-")), "store.db") })
  opened.push(store)
  const source = fakeTrackerSource({ rows: exampleTrackerRows(), self: "user-1" })
  const program = () => {
    const root = new Command("tracker")
      .exitOverride()
      .configureOutput({ writeErr: () => undefined, writeOut: () => undefined })
      .option("--json")
      .option("--brief")
    addTrackerCommands(root, {
      app: APP,
      open: async () => ({ account: ACCOUNT, store, source: () => source }),
      now: () => NOW,
      words: {
        team: { one: "repository", many: "repos", field: "repo", example: "octo-org/app" },
        sprint: { one: "milestone", many: "milestones", field: "milestone" },
      },
      changes: { one: "pull request", many: "pulls" },
    })
    return root
  }
  const run = async (...args: string[]) => {
    let data = ""
    const root = program()
    provide(root, { streams: { data: (text: string) => (data += text), diagnostic: () => {} } } as never)
    await root.parseAsync([...args, "--json"], { from: "user" })
    return { answer: JSON.parse(data) as Answer, root }
  }
  const cli = async (...args: string[]) => (await run(...args)).answer
  await cli("sync")
  await store.tracker.save(
    ACCOUNT,
    "team",
    [
      { externalId: "101", key: "octo-org/app", name: "app", updatedAt: NOW },
      { externalId: "102", key: "octo-org/docs", name: "docs", updatedAt: NOW },
    ],
    NOW,
  )
  const issue = (team: string, number: number, extra: Record<string, unknown> = {}) => ({
    externalId: `${team}#${number}`,
    key: `octo-org/${team === "101" ? "app" : "docs"}#${number}`,
    title: `Issue ${number} of ${team}`,
    team,
    url: `https://github.com/octo-org/${team === "101" ? "app" : "docs"}/issues/${number}`,
    createdAt: NOW - 30 * DAY,
    updatedAt: NOW - 30 * DAY,
    ...extra,
  })
  await store.tracker.save(
    ACCOUNT,
    "issue",
    [
      issue("101", 806, { creator: "user-2", labels: ["label-bug"], updatedAt: NOW - DAY }),
      issue("101", 7),
      issue("102", 7, { completedAt: NOW - 2 * DAY }),
    ],
    NOW,
  )
  await store.tracker.save(ACCOUNT, "comment", [{ externalId: "c-1", issue: "101#806", body: "Seen it too" }], NOW)
  const code = fakeCodeSource({ repositories: exampleCodeRows() })
  const repositories = await code.changes("repositories", { repository: null }, null)
  const changes = await code.changes("changes", { repository: "repo-1" }, null)
  if (!("items" in repositories) || !("items" in changes)) throw new Error("a reset")
  await store.code.save(ACCOUNT, "repositories", null, repositories.items, NOW)
  await store.code.save(ACCOUNT, "changes", "repo-1", changes.items, NOW)
  return { cli, run, store }
}

const keys = (answer: Answer) => answer.items.map((one) => one.key)

describe("issue references people type", () => {
  it("finds an issue by its number alone, its repository's short name or its web address, when one matches", async () => {
    const { cli } = await setup()
    for (const typed of ["806", "#806", "app#806", "https://github.com/octo-org/app/issues/806?utm=x"])
      expect((await cli("issues", "show", typed)).item.key, typed).toBe("octo-org/app#806")
    expect((await cli("issues", "comments", "list", "#806")).items.map((one) => one.issue_key)).toEqual([
      "octo-org/app#806",
    ])
    const [hit] = (await cli("issues", "search", "seen", "it", "too")).items
    expect(hit).toMatchObject({ kind: "comment", issue_key: "octo-org/app#806", excerpt: expect.any(String) })
  })

  it("names every issue a number matches, a pull request as one, and the repositories the copy holds", async () => {
    const { cli } = await setup()
    await expect(cli("issues", "show", "#7")).rejects.toThrow(
      /2 issues match #7: octo-org\/app#7, octo-org\/docs#7; name one by its whole key/,
    )
    await expect(cli("issues", "show", "acme/app#1")).rejects.toThrow(
      /acme\/app#1 is a pull request, not an issue; see pulls show acme\/app#1/,
    )
    await expect(cli("issues", "show", "octo-org/nope#1")).rejects.toThrow(
      /no repository octo-org\/nope in the copy; it holds octo-org\/docs, octo-org\/app, ENG; see repos list/,
    )
    await expect(cli("issues", "show", "octo-org/app#999")).rejects.toThrow(/no issue octo-org\/app#999 in the copy/)
  })
})

describe("issues list in the tracker's own words", () => {
  it("takes repo:, is:, the family's team: and time windows", async () => {
    const { cli } = await setup()
    expect(keys(await cli("issues", "list", 'repo:"octo-org/app"'))).toEqual(["octo-org/app#806", "octo-org/app#7"])
    expect(keys(await cli("issues", "list", 'team:"octo-org/docs"'))).toEqual(["octo-org/docs#7"])
    expect(keys(await cli("issues", "list", "is:closed"))).toEqual(["ENG-3"])
    expect(keys(await cli("issues", "list", "is:closed", "type:completed"))).toEqual(["ENG-3"])
    await expect(cli("issues", "list", "is:open", "type:completed")).rejects.toThrow(/name no state type in common/)
    expect(keys(await cli("issues", "list", "is:open", "label:Bug"))).toEqual(["ENG-1"])
    expect(keys(await cli("issues", "list", "updated>=2026-11-15"))).toEqual(["octo-org/app#806"])
    expect(keys(await cli("issues", "list", "created<2026-10-20"))).toEqual([
      "octo-org/app#806",
      "octo-org/docs#7",
      "octo-org/app#7",
    ])
    expect(keys(await cli("issues", "list", "closed>=2026-11-14"))).toEqual(["octo-org/docs#7"])
  })

  it("refuses a filter given as an option with the query term that does it", async () => {
    const { cli } = await setup()
    await expect(cli("issues", "list", "--state", "open")).rejects.toThrow(
      /issues list takes its filters in the query, not --state: is:open, is:closed or state:<name>/,
    )
    await expect(cli("issues", "list", "--since", "2026-11-01")).rejects.toThrow(/updated>=<date>/)
  })

  it("names the creator and the labels beside their ids, and leaves the texts out with --brief", async () => {
    const { cli } = await setup()
    const [row] = (await cli("issues", "list", 'repo:"octo-org/app"')).items
    expect(row).toMatchObject({ creator: "user-2", creator_name: "Bob Builder", labels_names: ["Bug"] })
    const [brief] = (await cli("issues", "list", "--brief")).items
    expect(brief).not.toHaveProperty("description")
    expect(brief).toHaveProperty("title")
  })

  it("prints a next page that reads the same words again, each in its place", async () => {
    const { run } = await setup()
    const { answer, root } = await run("issues", "list", "is:open", "updated>=2026-01-01", "--limit", "1")
    const [step] = answer.next as Parameters<typeof stepLine>[1][]
    expect(stepLine(root, step as Parameters<typeof stepLine>[1])).toBe(
      'tracker issues list is:open "updated>=2026-01-01" --page 2 --limit 1',
    )
  })
})
