import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CliError } from "@wirecat/cli-base"
import { Command } from "commander"
import { afterEach, describe, expect, it } from "vitest"
import { provide } from "../../cli/context.js"
import type { AppIdentity } from "../../ports/app.js"
import type { Level } from "../../sends/permissions.js"
import { type MessageStore, openStore } from "../../store/store.js"
import { api, MANIFEST } from "../../testing/tracker-graphql.js"
import { exampleTrackerRows, fakeTrackerSource } from "../testing/index.js"
import { TRACKER_WRITES } from "../writer.js"
import { trackerApiReferences } from "./api-references.js"
import { addTrackerCommands, type TrackerRun } from "./index.js"

const APP: AppIdentity = {
  command: "tracker",
  appName: "example-tracker-cli",
  envPrefix: "TRACKER",
  description: "synthetic",
  version: "1.0.0",
}
const ACCOUNT = { provider: "fake-tracker", account: "workspace" }

const opened: MessageStore[] = []
afterEach(async () => {
  for (const store of opened.splice(0)) await store.close()
})

type Row = Record<string, unknown>
type Answer = { items: Row[]; item: Row; meta: Row }

const setup = async (permissions: Record<string, Level> = {}) => {
  const rows = exampleTrackerRows()
  Object.assign(rows.user[1] as object, { handle: "bobby" })
  Object.assign(rows.issue[0] as object, { dueDate: "2026-12-04", milestone: "milestone-1" })
  Object.assign(rows.issue[1] as object, { dueDate: "2026-12-10" })
  rows.project.push({ externalId: "project-2", name: "Node.js runtime upgrade Q4", updatedAt: 5 })
  const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "tracker-agents-")), "store.db") })
  opened.push(store)
  const fake = fakeTrackerSource({ rows, self: "user-1" })
  const source = {
    ...fake,
    identified: async (_kind: string, text: string) => (/^P-ENG-\d+$/.test(text) ? "project-2" : undefined),
  }
  const home = mkdtempSync(join(tmpdir(), "tracker-journal-"))
  const env = { HOME: home, XDG_DATA_HOME: home, XDG_STATE_HOME: home, TRACKER_STATE_DIR: home }
  const settings = () => ({ profile: "work", permissions, permissionSources: {}, sendsPerHour: 0 })
  const run: TrackerRun = {
    account: ACCOUNT,
    store,
    source: () => source,
    writes: () => ({ writer: fake, app: APP, env, settings }),
  }
  let clock = Date.now()
  const signedIn = { yes: true }
  const cli = async (...args: string[]): Promise<Answer> => {
    let data = ""
    const root = new Command("tracker")
      .exitOverride()
      .configureOutput({ writeErr: () => undefined, writeOut: () => undefined })
      .option("--json")
      .option("--yes")
      .option("--dry-run")
    addTrackerCommands(root, {
      app: APP,
      open: async () => {
        if (!signedIn.yes)
          throw new CliError("not_found", "no profile named work", { reason: "profile.unknown", profiles: [] })
        return run
      },
      writes: TRACKER_WRITES,
      milestones: true,
      identifiers: true,
      now: () => clock,
    })
    provide(root, { streams: { data: (text: string) => (data += text), diagnostic: () => {} } } as never)
    await root.parseAsync([...args, "--json"], { from: "user" })
    return JSON.parse(data) as Answer
  }
  await cli("sync")
  return { cli, run, fake, signedIn, later: (ms: number) => (clock += ms) }
}

const keys = (answer: Answer) => answer.items.map((one) => one.key).sort()

describe("what an agent asks a tracker", () => {
  it("issues list narrows by due day, a range and none", async () => {
    const { cli } = await setup()
    expect(keys(await cli("issues", "list", "due:2026-12-04"))).toEqual(["ENG-1"])
    expect(keys(await cli("issues", "list", "due:2026-12-01..2026-12-31"))).toEqual(["ENG-1", "ENG-2"])
    expect(keys(await cli("issues", "list", "due:[2026-12-05 TO 2026-12-31]"))).toEqual(["ENG-2"])
    expect(keys(await cli("issues", "list", "due<=2026-12-04"))).toEqual(["ENG-1"])
    expect(keys(await cli("issues", "list", "due:none"))).toEqual(["ENG-3"])
  })

  it("type:open is every issue not done", async () => {
    const { cli } = await setup()
    const open = keys(await cli("issues", "list", "type:open"))
    const done = keys(await cli("issues", "list", "type:completed", "type:canceled"))
    expect([...open, ...done].sort()).toEqual(["ENG-1", "ENG-2", "ENG-3"])
    expect(open).toContain("ENG-1")
  })

  it("a handle, a first name, a part of a name and an identifier name one row; several are refused with each", async () => {
    const { cli, run } = await setup()
    expect(keys(await cli("issues", "list", "assignee:bobby"))).toEqual(["ENG-2"])
    expect(keys(await cli("issues", "list", "assignee:Builder"))).toEqual(["ENG-2"])
    expect(keys(await cli("issues", "list", "project:Billing"))).toEqual(["ENG-1", "ENG-2"])
    expect(keys(await cli("issues", "list", "project:P-ENG-124"))).toEqual([])
    await run.store.tracker.save(ACCOUNT, "project", [{ externalId: "project-3", name: "Billing two" }], 1)
    await expect(cli("issues", "list", "project:Billing")).rejects.toMatchObject({
      details: { reason: "tracker.reference", candidates: [expect.anything(), expect.anything()] },
    })
  })

  it("each issue names its project, milestone, team and assignee, null for none", async () => {
    const { cli } = await setup()
    const { items } = await cli("issues", "list")
    expect(items.find((one) => one.key === "ENG-1")).toMatchObject({
      identifier: "ENG-1",
      team_key: "ENG",
      project_name: "Billing revamp",
      milestone_name: "Beta",
      assignee_name: "Ada Owner",
    })
    expect(items.find((one) => one.key === "ENG-3")).toMatchObject({ project_name: null, assignee_name: null })
  })

  it("lists find rows by a bare word, milestones by project, and an issue's comments alone", async () => {
    const { cli } = await setup()
    expect((await cli("projects", "list", "node")).items.map((one) => one.external_id)).toEqual(["project-2"])
    expect((await cli("milestones", "list", "project:Billing")).items.map((one) => one.name)).toEqual(["Beta"])
    expect((await cli("issues", "comments", "list", "ENG-1")).items).toMatchObject([
      { author_name: expect.any(String) },
    ])
    expect((await cli("issues", "comments", "list", "ENG-2")).items).toEqual([])
  })

  it("a read says when its copy was synced, and that it is old", async () => {
    const { cli, later } = await setup()
    expect((await cli("issues", "list")).meta).toMatchObject({ as_of: expect.any(String), stale: false })
    later(45 * 60_000)
    expect((await cli("issues", "show", "ENG-1")).meta).toMatchObject({ stale: true })
  })

  it("update sets a due day and a milestone, and adds a label without dropping the others", async () => {
    const { cli, run } = await setup()
    await run.store.tracker.save(ACCOUNT, "label", [{ externalId: "label-ops", name: "Ops", team: null }], 1)
    const done = await cli("issues", "update", "ENG-1", "--add-label", "Ops", "--due", "2026-12-11")
    expect(done.item.issue).toMatchObject({ labels: ["label-bug", "label-ops"], due_date: "2026-12-11" })
    const removed = await cli("issues", "update", "ENG-1", "--remove-label", "Bug", "--due", "")
    expect(removed.item.issue).toMatchObject({ labels: ["label-ops"], due_date: null })
    await expect(cli("issues", "update", "ENG-1", "--label", "Bug", "--add-label", "Ops")).rejects.toMatchObject({
      details: { param: "--add-label" },
    })
    // ENG-3 has no project: the milestone's becomes its own.
    const moved = await cli("issues", "update", "ENG-3", "--milestone", "Beta")
    expect(moved.item.issue).toMatchObject({ milestone: "milestone-1", project: "project-1" })
    const made = await cli("milestones", "create", "--title", "GA", "--project", "Billing", "--due", "2026-12-20")
    expect(made.item.milestone).toMatchObject({ name: "GA", project: "project-1", target_date: "2026-12-20" })
  })

  it("--dry-run finds every reference, shows before and after, and sends nothing; a wrong one fails", async () => {
    const { cli, fake } = await setup()
    const plan = (await cli("issues", "update", "ENG-1", "--assignee", "bobby", "--due", "2026-12-10", "--dry-run"))
      .item
    expect(plan).toMatchObject({
      validation: { targets: "resolved" },
      plan: {
        target: { key: "ENG-1" },
        refused_by: ["issues.assign-others"],
        changes: expect.arrayContaining([
          { field: "due_date", from: "2026-12-04", to: "2026-12-10" },
          {
            field: "assignee",
            from: { id: "user-1", name: "Ada Owner" },
            to: { id: "user-2", name: "Bob Builder" },
          },
        ]),
      },
    })
    for (const args of [
      ["create", "--title", "X", "--assignee", "nobody"],
      ["create", "--title", "X", "--milestone", "00000000-0000-0000-0000-000000000000"],
      ["update", "ENG-404", "--title", "X"],
      ["comments", "create", "ENG-404", "--text", "X"],
    ])
      await expect(cli("issues", ...args, "--dry-run")).rejects.toThrow()
    expect(fake.sent).toEqual([])
  })
})

describe("a --dry-run with no profile on this computer", () => {
  it("still previews, with nothing to find the references in", async () => {
    const { cli, signedIn, fake } = await setup()
    signedIn.yes = false
    const preview = (await cli("issues", "comments", "create", "ENG-404", "--text", "x", "--dry-run")).item
    expect(preview).toMatchObject({ preview: true, path: ["issues", "comments", "create"] })
    expect(preview.plan).toBeUndefined()
    expect(fake.sent).toEqual([])
  })
})

describe("raw api writes over the copy", () => {
  const references = async () => {
    const { run } = await setup()
    const one = trackerApiReferences(MANIFEST, { api, open: async () => run })
    const operation = api.operations.find(({ id }) => id === "issueUpdate") as (typeof api.operations)[number]
    return { run, one, operation, command: new Command("api") }
  }

  it("take names for ids and check issues.assign-others as issues update does", async () => {
    const { one, operation, command } = await references()
    const input = { assigneeId: "bobby", projectId: "Billing", projectMilestoneId: "Beta" }
    const others = await one.resolve(command, operation, { id: "ENG-1", input }, { preview: false })
    expect(others.body).toEqual({
      id: "issue-1",
      input: { assigneeId: "user-2", projectId: "project-1", projectMilestoneId: "milestone-1" },
    })
    expect(others.keys).toEqual(["issues.assign-others"])
    const own = await one.resolve(
      command,
      operation,
      { id: "ENG-1", input: { assigneeId: "user-1" } },
      { preview: false },
    )
    expect(own.keys).toEqual([])
  })

  it("a preview refuses an id the copy does not hold; a write leaves a newer id to the tracker", async () => {
    const { one, operation, command } = await references()
    const id = "00000000-0000-4000-8000-000000000000"
    const body = { id: "ENG-1", input: { projectId: id } }
    await expect(one.resolve(command, operation, body, { preview: true })).rejects.toMatchObject({
      details: { reason: "tracker.reference" },
    })
    expect((await one.resolve(command, operation, body, { preview: false })).body).toEqual({ ...body, id: "issue-1" })
  })

  it("an answered issue is stored, and an answer of only its id changes nothing", async () => {
    const { run, one, operation, command } = await references()
    await one.written(command, operation, { issue: { id: "issue-1" } })
    expect((await run.store.tracker.get(ACCOUNT, "issue", "issue-1"))?.record.title).toBe(
      "Invoices fail for EUR accounts",
    )
    await one.written(command, operation, {
      issue: { id: "issue-1", identifier: "ENG-1", title: "Renamed", assignee: { id: "user-2" }, url: null },
    })
    expect((await run.store.tracker.get(ACCOUNT, "issue", "issue-1"))?.record).toMatchObject({
      title: "Renamed",
      assignee: "user-2",
      state: "state-doing",
    })
  })

  it("look inside a batch, and leave a project's labelIds alone", async () => {
    const { one, operation, command } = await references()
    const batch = { ...operation, id: "issueBatchCreate" } as typeof operation
    const body = { input: { issues: [{ title: "X", assigneeId: "bobby", labelIds: ["project-label"] }] } }
    const found = await one.resolve(command, batch, body, { preview: false })
    expect(found.body).toEqual({
      input: { issues: [{ title: "X", assigneeId: "user-2", labelIds: ["project-label"] }] },
    })
    expect(found.keys).toEqual(["issues.assign-others"])
  })
})
