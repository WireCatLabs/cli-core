import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CliError } from "@wirecat/cli-base"
import { afterEach, describe, expect, it } from "vitest"
import { runBudget } from "../background/budget.js"
import type { CodeRevision } from "../domain/code.js"
import type { MessageStore } from "../store/message-store.js"
import { openStore } from "../store/store.js"
import type { CodeSource } from "./source.js"
import { codeHistoryFrom, syncCode } from "./sync.js"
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
        fake.deleteRef("repo-1", "branch:main")
        return { repository: "repo-1", ref: "branch:main" }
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
    source.forcePush("repo-2", "branch:orphan", "o-1", [revision("o-1", day(1), [], "An orphan branch's start")])
    await syncCode(source, store, account, { now: NOW, since: day(5, 0) })
    expect(await store.code.revision(account, "repo-2", "o-1")).toBeUndefined()
    expect((await store.code.revision(account, "repo-1", "c-login"))?.generation).not.toBeNull()
    expect(await store.code.revision(account, "repo-1", "c-base")).toBeUndefined()

    await syncCode(source, store, account, { now: NOW + 60_000, since: day(1, 0) })
    expect(await store.code.revision(account, "repo-2", "o-1"), "a head wholly below the old floor").toBeDefined()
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

  it("reads 30 days on a first sync without --since-time, then lowers the floor a step a run down to 90", async () => {
    const store = await opened()
    const source = fakeCodeSource({ repositories: exampleCodeRows() })
    const ago = (days: number) => NOW - days * 86_400_000
    source.forcePush("repo-2", "branch:old", "d-20", [
      revision("d-100", ago(100), [], "Start the old line"),
      revision("d-80", ago(80), ["d-100"], "Grow the old line"),
      revision("d-50", ago(50), ["d-80"], "Keep the old line"),
      revision("d-20", ago(20), ["d-50"], "End the old line"),
    ])
    const stored = async () => {
      const ids = []
      for (const id of ["d-100", "d-80", "d-50", "d-20"])
        if (await store.code.revision(account, "repo-2", id)) ids.push(id)
      return ids
    }
    const hour = 3_600_000
    const floors = []
    const told = []
    for (let run = 0; run < 4; run += 1) {
      told.push(codeHistoryFrom(await store.code.repository(account, "repo-2"), NOW + run * hour))
      await syncCode(source, store, account, { now: NOW + run * hour })
      const repository = await store.code.repository(account, "repo-2")
      expect(repository?.backfillDoneAt, `run ${run}`).not.toBeNull()
      floors.push(repository?.backfillFrom)
      expect(await stored(), `run ${run}`).toEqual(
        [["d-20"], ["d-50", "d-20"], ["d-80", "d-50", "d-20"], ["d-80", "d-50", "d-20"]][run],
      )
    }
    expect(floors).toEqual([ago(30), ago(60), NOW + 2 * hour - 90 * 86_400_000, NOW + 2 * hour - 90 * 86_400_000])
    expect(told, "codeHistoryFrom tells a CLI each run's floor before it").toEqual(floors)
    const [low, mid, top] = await Promise.all(
      ["d-80", "d-50", "d-20"].map((id) => store.code.revision(account, "repo-2", id)),
    )
    expect(mid?.generation).toBeGreaterThan(low?.generation ?? Number.POSITIVE_INFINITY)
    expect(top?.generation).toBeGreaterThan(mid?.generation ?? Number.POSITIVE_INFINITY)

    await syncCode(source, store, account, { now: NOW + 4 * hour, since: ago(101) })
    expect(await stored(), "--since-time overrides the steps").toEqual(["d-100", "d-80", "d-50", "d-20"])
  })

  it("checks a head that moved while a lower floor's backfill spanned several runs", async () => {
    const store = await opened()
    const source = fakeCodeSource({ repositories: exampleCodeRows() })
    const ago = (days: number) => NOW - days * 86_400_000
    source.forcePush("repo-2", "branch:old", "d-20", [
      revision("d-50", ago(50), [], "Keep the old line"),
      revision("d-20", ago(20), ["d-50"], "End the old line"),
    ])
    await syncCode(source, store, account, { now: NOW })
    source.forcePush("repo-2", "branch:old", "d-21", [revision("d-21", ago(19), ["d-50"], "Redo the old line")])
    for (let run = 1; ; run += 1) {
      if (run > 200) throw new Error("the lower floor's backfill never finished")
      await syncCode(source, store, account, { now: NOW + run * 3_600_000, budget: runBudget({ requests: 1 }) })
      const repository = await store.code.repository(account, "repo-2")
      if (repository?.backfillFrom !== ago(30) && repository?.backfillDoneAt !== null) break
    }
    expect((await store.code.revision(account, "repo-2", "d-21"))?.generation).not.toBeNull()
    expect((await store.code.revision(account, "repo-2", "d-20"))?.unreachableAt).not.toBeNull()
  })

  it("raises a row stored with a lower floor's step above a parent the step raised", async () => {
    const store = await opened()
    const fake = fakeCodeSource({ repositories: exampleCodeRows() })
    const ago = (days: number) => NOW - days * 86_400_000
    fake.forcePush("repo-2", "branch:skew", "s-1", [
      revision("p-1", ago(10), [], "A parent with a later clock"),
      revision("s-1", ago(25), ["p-1"], "Its child"),
    ])
    // A host that lists by another date than the commit's own keeps the skewed parent from the first, shallow walk.
    const source: CodeSource = {
      ...fake,
      walk: async (scope, from, since, page, context) => {
        const answer = await fake.walk(scope, from, since, page, context)
        if (since <= ago(35)) return answer
        return { ...answer, items: answer.items.filter((one) => one.externalId !== "p-1") }
      },
    }
    await syncCode(source, store, account, { now: NOW, since: ago(30) })
    expect(await store.code.revision(account, "repo-2", "p-1")).toBeUndefined()
    fake.forcePush("repo-2", "branch:new", "n-1", [revision("n-1", ago(24), ["s-1"], "A child stored with the step")])
    await syncCode(source, store, account, { now: NOW + 60_000, since: ago(60) })
    const [parent, child, fresh] = await Promise.all(
      ["p-1", "s-1", "n-1"].map((id) => store.code.revision(account, "repo-2", id)),
    )
    expect(child?.generation).toBeGreaterThan(parent?.generation ?? Number.POSITIVE_INFINITY)
    expect(fresh?.generation).toBeGreaterThan(child?.generation ?? Number.POSITIVE_INFINITY)
  })

  it("reads a change again after a 404 it is still listed for, one step a run, with no failed stream", async () => {
    const store = await opened()
    const fake = fakeCodeSource({ repositories: exampleCodeRows() })
    let refused = 0
    const source: CodeSource = {
      ...fake,
      part: (scope, change, part, page, context) => {
        if (change === "pr-2" && refused++ === 0) throw new CliError("not_found", "the change answered 404")
        return fake.part(scope, change, part, page, context)
      },
    }
    for (let run = 0; run < 3; run += 1) {
      const report = await syncCode(source, store, account, { now: NOW + run * 60_000, since: day(2, 0) })
      expect(report.synced.filter((one) => one.error)).toEqual([])
    }
    const parts = await store.code.changeParts(account, "repo-1", "pr-2")
    expect(parts?.readAt).not.toBeNull()
    expect((await store.code.change(account, "repo-1", "pr-2"))?.deletedAt).toBeNull()
  })
})

describe("syncCode with parts given beside the cards", () => {
  const counted = (fake: CodeSource) => {
    const calls = { part: [] as string[], files: [] as string[] }
    const source: CodeSource = {
      ...fake,
      part: (scope, change, part, page, context) => {
        calls.part.push(`${change} ${part}`)
        return fake.part(scope, change, part, page, context)
      },
      files: (scope, revision, page, context) => {
        calls.files.push(revision)
        return fake.files(scope, revision, page, context)
      },
    }
    return { source, calls }
  }
  const changeIds = exampleCodeRows().flatMap((one) =>
    one.changes.map((change) => [one.repository.externalId, change.change.externalId] as const),
  )
  const partsOf = async (store: MessageStore) =>
    Promise.all(changeIds.map(([repository, change]) => store.code.changeParts(account, repository, change)))

  it("stores what the part reads would and reads no part", async () => {
    const plain = await opened()
    await syncCode(fakeCodeSource({ repositories: exampleCodeRows() }), plain, account, { now: NOW, since: day(2, 0) })
    const given = await opened()
    const { source, calls } = counted(fakeCodeSource({ repositories: exampleCodeRows(), partsWithCards: true }))
    const report = await syncCode(source, given, account, { now: NOW, since: day(2, 0) })
    expect(report.complete).toBe(true)
    expect(calls.part).toEqual([])
    expect(await partsOf(given)).toEqual(await partsOf(plain))
    // A report of changes saved counts pull requests, not the files and reviews that came with them.
    const changesSaved = report.synced
      .filter((one) => one.stream === "changes")
      .reduce((sum, one) => sum + one.saved, 0)
    expect(changesSaved).toBe(changeIds.length)
  })

  it("reads only the part the card left out", async () => {
    const store = await opened()
    const fake = fakeCodeSource({ repositories: exampleCodeRows(), partsWithCards: true })
    fake.cap("repo-1", "pr-1", "files", 1)
    const { source, calls } = counted(fake)
    await syncCode(source, store, account, { now: NOW, since: day(2, 0) })
    expect(calls.part).toEqual(["pr-1 files", "pr-1 revisions", "pr-1 reviews", "pr-1 comments"])
    expect((await store.code.changeParts(account, "repo-1", "pr-1"))?.readAt).not.toBeNull()
  })

  it("reads files only of revisions no change lists or merged as, when the source says outside-changes", async () => {
    const store = await opened()
    const rows = exampleCodeRows()
    const { source, calls } = counted(
      fakeCodeSource({ repositories: rows, partsWithCards: true, revisionFiles: "outside-changes" }),
    )
    const report = await syncCode(source, store, account, { now: NOW, since: day(2, 0) })
    expect(report.complete).toBe(true)
    const covered = new Set(
      rows.flatMap((one) =>
        one.changes.flatMap((change) => [
          ...change.revisions.map((revision) => revision.revision),
          ...(change.change.mergeRevision ? [change.change.mergeRevision] : []),
        ]),
      ),
    )
    const stored: string[] = []
    for (const one of rows)
      for (const revision of one.revisions)
        if (await store.code.revision(account, one.repository.externalId, revision.externalId))
          stored.push(revision.externalId)
    const outside = stored.filter((id) => !covered.has(id))
    expect(outside.length).toBeGreaterThan(0)
    expect(stored.length).toBeGreaterThan(outside.length)
    expect([...calls.files].sort()).toEqual([...outside].sort())
  })
})
