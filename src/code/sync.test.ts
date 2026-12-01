import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { runBudget } from "../background/budget.js"
import type { CodeRevision } from "../domain/code.js"
import type { MessageStore } from "../store/message-store.js"
import { openStore } from "../store/store.js"
import { syncCode } from "./sync.js"
import { type CodeSyncFixture, codeSyncContract, exampleCodeRows, fakeCodeSource } from "./testing/index.js"

const account = { provider: "fake-code", account: "acme" }
const NOW = Date.UTC(2026, 0, 20, 12)
const day = (date: number, hour = 9) => Date.UTC(2026, 0, date, hour)
const stores: MessageStore[] = []
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
})

const opened = async () => {
  const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "code-sync-")), "store.db") })
  stores.push(store)
  return store
}

const revision = (externalId: string, committedAt: number, parents: string[], title: string): CodeRevision => ({
  externalId,
  author: { kind: "signature", name: "Synthetic ana", email: "ana@example.com" },
  committedAt,
  title,
  parents,
})

/** The fake over the example rows, a fresh store, and every fault the sync contract injects. */
const fixture = async (): Promise<CodeSyncFixture> => {
  const fake = fakeCodeSource({ repositories: exampleCodeRows() })
  const app = { repository: "repo-1" }
  return {
    source: fake,
    store: await opened(),
    account,
    now: NOW,
    since: day(2, 0),
    faults: {
      review: () => {
        fake.review("repo-1", {
          externalId: "review-late",
          change: "pr-4",
          status: "commented",
          author: { externalId: "user-ben", kind: "user", login: "ben" },
          body: "One more look at the theme.",
          submittedAt: day(19),
        })
        return { repository: "repo-1", change: "pr-4", review: "review-late" }
      },
      gc: () => {
        fake.gc("repo-1", "c-base")
        return { repository: "repo-1", revision: "c-base" }
      },
      removeDuring: () => {
        fake.removeDuring({ stream: "changes", scope: app, id: "pr-1" }, 0)
        return { repository: "repo-1", removed: "pr-1", skipped: "pr-3" }
      },
      forcePush: () => {
        fake.forcePush("repo-1", "branch:main", "c-rewrite", [
          revision("c-rewrite", day(15), ["c-revert"], "Rewrite the cache docs"),
        ])
        return {
          repository: "repo-1",
          ref: "branch:main",
          dropped: ["c-agent"],
          reach: () => fake.forcePush("repo-1", "branch:keep", "c-agent"),
        }
      },
      deleteRef: () => {
        fake.deleteRef("repo-1", "tag:v1.0")
        return { repository: "repo-1", ref: "tag:v1.0" }
      },
      lateMerge: () => {
        fake.forcePush("repo-1", "branch:main", "c-late", [
          revision("c-side-1", day(3), ["c-base"], "Start the export"),
          revision("c-side-2", day(4), ["c-side-1"], "Finish the export"),
          revision("c-late", day(15), ["c-agent", "c-side-2"], "Merge pull request #5 from acme/export"),
        ])
        return { repository: "repo-1", revisions: ["c-late", "c-side-1", "c-side-2"] }
      },
      touchChange: () => {
        fake.touch({ stream: "changes", scope: app, id: "pr-2" })
        return { repository: "repo-1", change: "pr-2" }
      },
      removeChange: ({ repository, change }) => fake.remove({ stream: "changes", scope: { repository }, id: change }),
      denyPart: () => {
        fake.denyPart("reviews")
        fake.touch({ stream: "changes", scope: app, id: "pr-2" })
        return { repository: "repo-1", change: "pr-2", part: "reviews" }
      },
      deny: () => {
        fake.deny("repo-2")
        return { repository: "repo-2" }
      },
    },
  }
}

describe("codeSyncContract over the fake code host", () => {
  for (const one of codeSyncContract(fixture)) it(one.name, () => one.run())
})

describe("syncCode's commit graph", () => {
  it("gives every stored revision a generation above each stored parent's once the backfill is done", async () => {
    const store = await opened()
    const source = fakeCodeSource({ repositories: exampleCodeRows() })
    await syncCode(source, store, account, { now: NOW, since: day(5, 0) })
    expect((await store.code.revision(account, "repo-1", "c-login"))?.generation).not.toBeNull()
    expect(await store.code.revision(account, "repo-1", "c-base")).toBeUndefined()

    await syncCode(source, store, account, { now: NOW + 60_000, since: day(1, 0) })
    const app = await store.code.repository(account, "repo-1")
    expect(app?.backfillFrom).toBe(day(1, 0))
    expect(app?.backfillDoneAt).toBe(NOW + 60_000)
    const ids = exampleCodeRows()[0]?.revisions.map((one) => one.externalId) ?? []
    for (const id of ids) {
      const child = await store.code.revision(account, "repo-1", id)
      expect(child?.generation, id).toBeGreaterThanOrEqual(child?.record.committedAt ?? Number.POSITIVE_INFINITY)
      for (const parent of child?.record.parents ?? []) {
        const stored = await store.code.revision(account, "repo-1", parent)
        expect(child?.generation, `${id} above ${parent}`).toBeGreaterThan(
          stored?.generation ?? Number.POSITIVE_INFINITY,
        )
      }
    }
  })

  it("keeps generations unwritten while a backfill runs, so no graph walk prunes", async () => {
    const store = await opened()
    const source = fakeCodeSource({ repositories: exampleCodeRows() })
    const report = await syncCode(source, store, account, { now: NOW, since: day(2, 0), budget: budgetOf(12) })
    expect(report.complete).toBe(false)
    const head = await store.code.revision(account, "repo-1", "c-agent")
    if (head) expect(head.generation).toBeNull()
    expect((await store.code.repository(account, "repo-1"))?.backfillDoneAt).toBeNull()
  })
})

const budgetOf = (requests: number) => runBudget({ requests })
