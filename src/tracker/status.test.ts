import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { runBudget } from "../background/budget.js"
import { type MessageStore, openStore } from "../store/store.js"
import { trackerStatus } from "./status.js"
import { syncTracker } from "./sync.js"
import { exampleTrackerRows, fakeTrackerSource } from "./testing/index.js"

const account = { provider: "fake-tracker", account: "workspace" }
const T = Date.UTC(2026, 11, 1)
const stores: MessageStore[] = []
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
})

it("gives each round, one per container for a scoped kind, partial while it stopped before its last page", async () => {
  const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "tracker-status-")), "store.db") })
  stores.push(store)
  expect(await trackerStatus(store, account, { profile: "work", now: T })).toEqual([])
  const source = fakeTrackerSource({ rows: exampleTrackerRows(), scoped: ["issue"], pageSize: 1 })
  await syncTracker(source, store, account, { now: T, budget: runBudget({ requests: 13 }) })
  const stopped = await trackerStatus(store, account, { profile: "work", now: T })
  const issue = stopped.find((one) => one.kind === "issue")
  expect(issue).toMatchObject({ scope: "team-1", job: "tracker issue team-1", profile: "work", total: null })
  expect(stopped.find((one) => one.kind === "team")).toMatchObject({ scope: null, state: "complete", done: 1 })
  const partial = stopped.find((one) => one.state === "partial")
  expect(partial).toMatchObject({ round: "full" })
  expect(partial?.cursor_age_ms).not.toBeNull()

  await syncTracker(source, store, account, { now: T })
  const done = await trackerStatus(store, account, { profile: "work", now: T })
  expect(done.every((one) => one.state === "complete" && one.round === null)).toBe(true)
  expect(done.find((one) => one.kind === "issue")).toMatchObject({ done: 3, line: expect.stringContaining("complete") })
})
