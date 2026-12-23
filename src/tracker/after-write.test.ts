import { join } from "node:path"
import { afterEach, describe, it } from "vitest"
import { type MessageStore, openStore } from "../store/store.js"
import { type AfterWriteProbe, afterWriteContract, allowedProfile } from "../testing/after-write-contract.js"
import { syncTracker } from "./sync.js"
import { exampleTrackerRows, fakeTrackerSource } from "./testing/index.js"
import {
  commentTrackerIssue,
  createTrackerIssue,
  createTrackerMilestone,
  type TrackerWriteContext,
  updateTrackerIssue,
} from "./writes.js"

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

const TRACKER = { provider: "fake-tracker", account: "example" }
const trackerOver = async (probe: AfterWriteProbe) => {
  const keys = ["issues.create", "issues.update", "issues.comment", "issues.comments.create", "milestones.create"]
  const profile = allowedProfile(...keys)
  const store = await storeIn(profile.home)
  await store.accounts.saveAccount(TRACKER, { name: null })
  const source = fakeTrackerSource({ rows: exampleTrackerRows(), self: "user-1" })
  await syncTracker(source, store, TRACKER, { now: NOW })
  const context: TrackerWriteContext = {
    store: probe.asked(store),
    account: TRACKER,
    ask,
    writes: { writer: probe.writer(source), ...profile },
  }
  const rows = exampleTrackerRows()
  return { ...profile, context, issue: rows.issue[0]?.externalId as string, project: rows.project[0]?.name as string }
}
type Tracker = Awaited<ReturnType<typeof trackerOver>>

const TRACKER_WRITES: Record<string, (t: Tracker) => unknown> = {
  "issue create": ({ context }) => createTrackerIssue(context, { title: "Example" }),
  "issue update": ({ context, issue }) => updateTrackerIssue(context, issue, { title: "New" }),
  "issue comment": ({ context, issue }) => commentTrackerIssue(context, issue, "Example"),
  "milestone create": ({ context, project }) => createTrackerMilestone(context, { title: "Example", project }),
}

describe("tracker writes", () => {
  for (const [write, act] of Object.entries(TRACKER_WRITES)) {
    const { name, run } = afterWriteContract(write, async (probe) => {
      const tracker = await trackerOver(probe)
      return { act: async () => act(tracker), journal: tracker.journal }
    })
    it(name, run)
  }
})
