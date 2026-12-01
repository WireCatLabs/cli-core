import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { runBudget } from "../background/budget.js"
import type { TrackerKind } from "../domain/tracker.js"
import { type MessageStore, openStore } from "../store/store.js"
import { syncTracker } from "./sync.js"
import { exampleTrackerRows, type FakeTrackerRows, fakeTrackerSource } from "./testing/index.js"

const account = { provider: "fake-tracker", account: "github.com/1/acme" }
const T = Date.UTC(2026, 11, 1)
const DAYS = 86_400_000
const SCOPED: TrackerKind[] = ["team", "state", "label", "sprint", "issue", "comment"]
const stores: MessageStore[] = []
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
})

const storeOf = async () => {
  const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "tracker-scoped-")), "store.db") })
  stores.push(store)
  return store
}

/** Two repositories read as teams, each with two issues and a comment. */
const twoRepos = (): FakeTrackerRows => {
  const base = exampleTrackerRows()
  const repo = (team: string, n: number) => ({
    team: { externalId: team, key: team.toUpperCase(), name: team, updatedAt: T },
    label: { externalId: `${team}-bug`, name: "bug", team, updatedAt: T },
    issues: [1, 2].map((k) => ({
      externalId: `${team}#${k}`,
      key: `${team.toUpperCase()}-${k}`,
      title: `Issue ${k} of ${team}`,
      state: "state-todo",
      team,
      labels: [],
      createdAt: T,
      updatedAt: T + n * 10 + k,
    })),
    comment: { externalId: `${team}-c`, issue: `${team}#1`, body: `On ${team}`, updatedAt: T + n * 10 + 5 },
  })
  const app = repo("app", 1)
  const web = repo("web", 2)
  return {
    team: [app.team, web.team],
    user: base.user,
    label: [app.label, web.label],
    issue: [...app.issues, ...web.issues],
    comment: [app.comment, web.comment],
  }
}

const live = async (store: MessageStore, kind: TrackerKind) =>
  (await store.tracker.list(account, kind)).items.map((one) => one.record.externalId).sort()

describe("syncTracker over a tracker read one container at a time", () => {
  it("**keeps a repository's rows when the owner takes it out of scope, and lists it in full when it is back**", async () => {
    const store = await storeOf()
    const source = fakeTrackerSource({ rows: twoRepos(), scoped: SCOPED })
    const first = await syncTracker(source, store, account, { now: T })
    expect(first.complete).toBe(true)
    expect(first.synced.filter((one) => one.kind === "issue").map((one) => one.scope)).toEqual(["app", "web"])
    expect(await live(store, "issue")).toEqual(["app#1", "app#2", "web#1", "web#2"])

    source.choose(["app"])
    const removed = await syncTracker(source, store, account, { now: T + DAYS, rescan: true })
    expect(removed.scopes).toEqual({ read: ["app"], refused: [], removed: ["web"] })
    expect(removed.synced.reduce((sum, one) => sum + one.unlisted, 0)).toBe(0)
    expect(await live(store, "issue")).toEqual(["app#1", "app#2", "web#1", "web#2"])
    expect(await live(store, "comment")).toEqual(["app-c", "web-c"])
    expect(await live(store, "team")).toEqual(["app", "web"])

    source.remove("issue", "web#2")
    source.choose(["app", "web"])
    const back = await syncTracker(source, store, account, { now: T + 2 * DAYS })
    expect(back.scopes?.removed).toEqual([])
    expect(back.synced.find((one) => one.kind === "issue" && one.scope === "web")).toMatchObject({
      round: "full",
      pass: "complete",
      unlisted: 1,
    })
    expect(await live(store, "issue")).toEqual(["app#1", "app#2", "web#1"])
  })

  it("**marks deleted only inside the repository listed in full, and none of a refused one**", async () => {
    const store = await storeOf()
    const source = fakeTrackerSource({ rows: twoRepos(), scoped: SCOPED })
    await syncTracker(source, store, account, { now: T })

    source.remove("issue", "app#2")
    source.remove("issue", "web#2")
    source.deny("web")
    const report = await syncTracker(source, store, account, { now: T + DAYS })
    expect(report.scopes).toEqual({ read: ["app", "web"], refused: ["web"], removed: [] })
    expect(report.synced.find((one) => one.kind === "issue" && one.scope === "app")).toMatchObject({
      pass: "complete",
      unlisted: 1,
    })
    expect(report.synced.find((one) => one.kind === "issue" && one.scope === "web")).toMatchObject({
      pass: "held",
      unlisted: 0,
    })
    expect(await live(store, "issue")).toEqual(["app#1", "web#1", "web#2"])
    expect(await live(store, "team")).toEqual(["app", "web"])
  })

  it("marks a deleted comment inside its repository, and says when every container's pass ran", async () => {
    const rows = twoRepos()
    rows.comment?.push({ externalId: "web-d", issue: "web#2", body: "Still here", updatedAt: T + 30 })
    const store = await storeOf()
    const source = fakeTrackerSource({ rows, scoped: SCOPED })
    const first = await syncTracker(source, store, account, { now: T })
    expect(first.deletions.checked).toBe(new Date(T).toISOString())
    source.remove("comment", "web-c")
    const report = await syncTracker(source, store, account, { now: T + DAYS })
    expect(report.synced.find((one) => one.kind === "comment" && one.scope === "web")).toMatchObject({ unlisted: 1 })
    expect(report.synced.find((one) => one.kind === "comment" && one.scope === "app")).toMatchObject({ unlisted: 0 })
    expect(await live(store, "comment")).toEqual(["app-c", "web-d"])
    expect(report.deletions.checked).toBe(new Date(T + DAYS).toISOString())
  })

  it("holds a pass that would empty most of one repository, counting that repository's rows alone", async () => {
    const rows = twoRepos()
    const many = Array.from({ length: 12 }, (_, k) => ({
      externalId: `web#${k + 10}`,
      key: `WEB-${k + 10}`,
      title: `More ${k}`,
      state: "state-todo",
      team: "web",
      labels: [],
      createdAt: T,
      updatedAt: T + 100 + k,
    }))
    rows.issue = [...(rows.issue ?? []), ...many]
    const store = await storeOf()
    const source = fakeTrackerSource({ rows, scoped: SCOPED, pageSize: 50 })
    await syncTracker(source, store, account, { now: T })
    for (const one of many.slice(0, 8)) source.remove("issue", one.externalId)
    source.remove("issue", "app#2")
    const report = await syncTracker(source, store, account, { now: T + DAYS })
    expect(report.synced.find((one) => one.kind === "issue" && one.scope === "web")).toMatchObject({
      pass: "held",
      unlisted: 0,
    })
    expect(report.synced.find((one) => one.kind === "issue" && one.scope === "app")).toMatchObject({ unlisted: 1 })
  })

  it("keeps a kind read across repositories, as users are, from marking any row deleted", async () => {
    const store = await storeOf()
    const source = fakeTrackerSource({ rows: twoRepos(), scoped: SCOPED })
    await syncTracker(source, store, account, { now: T })
    source.remove("user", "user-2")
    const report = await syncTracker(source, store, account, { now: T + DAYS })
    expect(report.synced.find((one) => one.kind === "user")?.pass).toBeUndefined()
    expect(await live(store, "user")).toEqual(["user-1", "user-2"])
  })

  it("goes on with the next repository after a run stopped by its budget", async () => {
    const store = await storeOf()
    const source = fakeTrackerSource({ rows: twoRepos(), scoped: SCOPED })
    let report = await syncTracker(source, store, account, { now: T, budget: runBudget({ requests: 5 }) })
    expect(report.state).toBe("partial")
    for (let n = 0; n < 20 && report.state === "partial"; n++)
      report = await syncTracker(source, store, account, { now: T, budget: runBudget({ requests: 5 }) })
    expect(report.state).toBe("complete")
    expect(await live(store, "issue")).toEqual(["app#1", "app#2", "web#1", "web#2"])
    expect(await live(store, "comment")).toEqual(["app-c", "web-c"])
  })
})

describe("syncTracker's id pass", () => {
  it("saves each page of ids under its own name, so a page never rewrites the ids before it", async () => {
    const store = await storeOf()
    const source = fakeTrackerSource({ rows: exampleTrackerRows(), pageSize: 1 })
    await syncTracker(source, store, account, { now: T })
    source.remove("issue", "issue-3")
    const passOf = async () =>
      JSON.parse((await store.sync.syncState(account, "tracker:issue:pass"))?.value ?? "null") as {
        pages?: number
        ids?: string[]
      } | null
    for (let n = 0; n < 100 && !(await passOf())?.pages; n++)
      await syncTracker(source, store, account, { now: T + DAYS, budget: runBudget({ requests: 2 }) })
    expect(await passOf()).toMatchObject({ pages: 1 })
    expect((await passOf())?.ids).toBeUndefined()
    expect(JSON.parse((await store.sync.syncState(account, "tracker:issue:pass:0"))?.value ?? "null")).toEqual([
      "issue-1",
    ])
    const done = await syncTracker(source, store, account, { now: T + DAYS })
    expect(done.synced.find((one) => one.kind === "issue")).toMatchObject({ pass: "complete", unlisted: 1 })
    expect(await live(store, "issue")).toEqual(["issue-1", "issue-2"])
  })

  it("finishes a pass an older build began with its ids in one list", async () => {
    const store = await storeOf()
    const source = fakeTrackerSource({ rows: exampleTrackerRows(), pageSize: 2 })
    await syncTracker(source, store, account, { now: T })
    source.remove("issue", "issue-3")
    await store.sync.setSyncState(
      account,
      "tracker:issue:pass",
      JSON.stringify({ v: 1, started: T + DAYS, page: "2", ids: ["issue-1", "issue-2"] }),
    )
    const done = await syncTracker(source, store, account, { now: T + DAYS })
    expect(done.synced.find((one) => one.kind === "issue")).toMatchObject({ pass: "complete", unlisted: 1 })
    expect(await live(store, "issue")).toEqual(["issue-1", "issue-2"])
  })
})
