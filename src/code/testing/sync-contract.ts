import assert from "node:assert/strict"
import { runBudget } from "../../background/budget.js"
import { type CodePart, type CodeRevision, forbiddenCodeField } from "../../domain/code.js"
import type { ContractCase } from "../../meetings/index.js"
import type { MessageStore } from "../../store/store.js"
import type { AccountKey } from "../../store/types.js"
import type { CodeScope, CodeSource } from "../source.js"
import { type CodeSyncOptions, type CodeSyncReport, syncCode } from "../sync.js"

const MINUTE = 60_000
const DAY = 86_400_000
const MAX_PAGES = 1_000

/** A change on the host: its repository's id and its own. */
export interface CodeSyncChange {
  repository: string
  change: string
}

/** Faults a case injects on the host's side; each is opt-in, and a case whose hook is absent passes without running. */
export interface CodeSyncFaults {
  /** Gives an open change a review that moves no `updatedAt` and shows up in no change feed. */
  review?(): (CodeSyncChange & { review: string }) | Promise<CodeSyncChange & { review: string }>
  /** Before the first sync: the host forgets a revision above the floor that a stored one names as its parent. */
  gc?(): { repository: string; revision: string } | Promise<{ repository: string; revision: string }>
  /**
   * Arranges that `removed` is deleted on the host while the next changes id pass reads the repository, so an offset
   * pass skips `skipped`, which still exists.
   */
  removeDuring?():
    | { repository: string; removed: string; skipped: string }
    | Promise<{ repository: string; removed: string; skipped: string }>
  /**
   * Force-pushes a ref so `dropped` is reached by no live ref; `reach` then points another ref at them.
   */
  forcePush?(): ForcePush | Promise<ForcePush>
  /** Deletes a ref whose head no other ref reaches. */
  deleteRef?(): { repository: string; ref: string } | Promise<{ repository: string; ref: string }>
  /** Pushes a branch committed before the last sync and merged after it, and names its revisions. */
  lateMerge?(): { repository: string; revisions: string[] } | Promise<{ repository: string; revisions: string[] }>
  /** Changes a change whose files take more than one page, so the next sync reads them again. */
  touchChange?(): CodeSyncChange | Promise<CodeSyncChange>
  /** Deletes a change on the host. */
  removeChange?(change: CodeSyncChange): void | Promise<void>
  /** Refuses one part of every change from now on, and touches the change named so it is read again. */
  denyPart?(): (CodeSyncChange & { part: CodePart }) | Promise<CodeSyncChange & { part: CodePart }>
  /** Refuses one repository to the sign-in from now on. */
  deny?(): { repository: string } | Promise<{ repository: string }>
}

export interface ForcePush {
  repository: string
  ref: string
  dropped: string[]
  reach(): void | Promise<void>
}

/** A source over a host, a store that has never synced the account, and the clock the first sync runs at. */
export interface CodeSyncFixture {
  source: CodeSource
  store: MessageStore
  account: AccountKey
  /** When the first sync runs; each later sync of a case runs after it. */
  now: number
  /** The floor of the first sync (`--since-time`): some of the host's revisions are older. */
  since: number
  faults?: CodeSyncFaults
}

const pages = async <T>(
  read: (page: string | undefined) => Promise<{ items?: T[]; hasMore: boolean; nextCursor?: string }>,
) => {
  const items: T[] = []
  let page: string | undefined
  for (let count = 0; count < MAX_PAGES; count += 1) {
    const answer = await read(page)
    items.push(...(answer.items ?? []))
    if (!answer.hasMore) return items
    page = answer.nextCursor
  }
  throw new assert.AssertionError({ message: `more than ${MAX_PAGES} pages` })
}

const listed = async <S extends "refs" | "changes">(source: CodeSource, stream: S, scope: CodeScope) =>
  pages(async (page) => {
    const answer = await source.changes(stream, scope, null, page)
    assert.ok(!("reset" in answer), `${stream}: a full list is never a dead cursor`)
    return answer
  })

/** Every change of every repository the source reads now, as its full list names them. */
const changesOf = async (source: CodeSource) => {
  const found: CodeSyncChange[] = []
  for (const { repository } of await source.scopes("changes"))
    if (repository !== null)
      for (const change of await listed(source, "changes", { repository }))
        found.push({ repository, change: change.externalId })
  return found
}

/** Every revision reachable from every ref of every repository, with no floor. */
const revisionsOf = async (source: CodeSource) => {
  const found = new Map<string, { repository: string; revision: CodeRevision }>()
  for (const { repository } of await source.scopes("refs")) {
    if (repository === null) continue
    for (const ref of await listed(source, "refs", { repository }))
      for (const revision of await pages((page) => source.walk({ repository }, ref.head, 0, page)))
        found.set(`${repository}/${revision.externalId}`, { repository, revision })
  }
  return [...found.values()]
}

const sorted = (values: Iterable<string>) => [...values].sort()

/** The store holds what the host lists for every change, and every revision above the floor and none below. */
const matchesHost = async (fixture: CodeSyncFixture, floor: number) => {
  const { source, store, account } = fixture
  for (const { repository, change } of await changesOf(source)) {
    const stored = await store.code.changeParts(account, repository, change)
    assert.ok(stored, `${repository} ${change}: the change is stored`)
    const part = async (name: CodePart) =>
      (await pages((page) => source.part({ repository }, change, name, page))) as unknown as Record<string, unknown>[]
    assert.deepEqual(
      sorted(stored.files.map((one) => one.path)),
      sorted((await part("files")).map((one) => String(one.path))),
      `${repository} ${change}: its files are the host's`,
    )
    assert.deepEqual(
      sorted(stored.revisions.map((one) => one.revision)),
      sorted((await part("revisions")).map((one) => String(one.revision))),
      `${repository} ${change}: its revisions are the host's`,
    )
    assert.deepEqual(
      sorted(stored.reviews),
      sorted((await part("reviews")).map((one) => String(one.externalId))),
      `${repository} ${change}: its reviews are the host's, a review given after the merge too`,
    )
    assert.deepEqual(
      sorted(stored.comments),
      sorted((await part("comments")).map((one) => String(one.externalId))),
      `${repository} ${change}: its comments are the host's`,
    )
    const card = await store.code.change(account, repository, change)
    assert.equal(forbiddenCodeField(card), undefined, `${repository} ${change}: no field the domain forbids`)
  }
  for (const { repository, revision } of await revisionsOf(source)) {
    const stored = await store.code.revision(account, repository, revision.externalId)
    if (revision.committedAt >= floor) {
      assert.ok(stored, `${repository} ${revision.externalId}: a revision above the floor is stored`)
      assert.equal(forbiddenCodeField(stored), undefined, `${repository} ${revision.externalId}: no forbidden field`)
    } else assert.equal(stored, undefined, `${repository} ${revision.externalId}: the first sync stops at the floor`)
  }
}

const repositoriesOf = async (source: CodeSource) =>
  (await source.scopes("refs")).flatMap((one) => (one.repository === null ? [] : [one.repository]))

const assertSaved = (report: CodeSyncReport, what: string) => {
  const failed = report.synced.filter((one) => one.error !== undefined)
  assert.deepEqual(failed, [], `${what}: no stream failed`)
}

/**
 * What every code CLI's sync does over its adapter, whatever the host (docs/dev/CODE.md, The contract kit): run each
 * case in the adapter's tests, with a fresh store each time. @experimental
 */
export const codeSyncContract = (make: () => CodeSyncFixture | Promise<CodeSyncFixture>): ContractCase[] => {
  const sync = (fixture: CodeSyncFixture, at: number, options: CodeSyncOptions = {}) =>
    syncCode(fixture.source, fixture.store, fixture.account, { now: at, since: fixture.since, ...options })
  /** Runs of a budget of one request each, until one completes; `each` runs after every run. */
  const stepped = async (fixture: CodeSyncFixture, at: number, most: number, each?: () => Promise<void>) => {
    for (let runs = 1; runs <= most; runs += 1) {
      const report = await sync(fixture, at, { budget: runBudget({ requests: 1 }) })
      assertSaved(report, `run ${runs}`)
      await each?.()
      if (report.complete) return runs
    }
    throw new assert.AssertionError({ message: `a budget of one request never finished in ${most} runs` })
  }
  return [
    {
      name: "a first sync stores every stream down to the floor, and a second saves nothing",
      async run() {
        const fixture = await make()
        const first = await sync(fixture, fixture.now)
        assertSaved(first, "the first sync")
        assert.ok(first.complete, "the first sync completes")
        await matchesHost(fixture, fixture.since)
        for (const repository of await repositoriesOf(fixture.source)) {
          const stored = await fixture.store.code.repository(fixture.account, repository)
          assert.ok(stored?.backfillDoneAt, `${repository}: the backfill is done`)
        }
        const second = await sync(fixture, fixture.now + MINUTE)
        assert.equal(second.progress.saved, 0, "a second sync saves nothing")
      },
    },
    {
      name: "runs of one request each go on where they stopped and end as one run does",
      async run() {
        const whole = await make()
        const requests = (await sync(whole, whole.now)).progress.requests
        const fixture = await make()
        const runs = await stepped(fixture, fixture.now, requests * 2 + 10)
        assert.ok(runs <= requests * 2 + 10, "each run goes on from where the last stopped")
        await matchesHost(fixture, fixture.since)
      },
    },
    {
      name: "after deletions on the host, runs of one request each still finish and mark them deleted",
      async run() {
        const fixture = await make()
        if (!fixture.faults?.removeChange || !fixture.faults.deleteRef) return
        await sync(fixture, fixture.now)
        const [target] = await changesOf(fixture.source)
        assert.ok(target, "the fixture's host holds a change")
        await fixture.faults.removeChange(target)
        const { repository, ref } = await fixture.faults.deleteRef()
        await stepped(fixture, fixture.now + DAY + MINUTE, 500)
        assert.ok(
          (await fixture.store.code.change(fixture.account, target.repository, target.change))?.deletedAt,
          `${target.change}: a change the host lost is marked deleted`,
        )
        assert.ok((await fixture.store.code.ref(fixture.account, repository, ref))?.deletedAt, `${ref}: marked deleted`)
      },
    },
    {
      name: "changes are read before any walk, and files only after every other task",
      async run() {
        const fixture = await make()
        const { store, account } = fixture
        const changes = await changesOf(fixture.source)
        const revisions = await revisionsOf(fixture.source)
        const repositories = await repositoriesOf(fixture.source)
        await stepped(fixture, fixture.now, 500, async () => {
          const stored = await Promise.all(
            revisions.map(({ repository, revision }) => store.code.revision(account, repository, revision.externalId)),
          )
          const read = await Promise.all(
            changes.map(({ repository, change }) => store.code.changeParts(account, repository, change)),
          )
          for (const [at, one] of stored.entries()) {
            const repository = revisions[at]?.repository as string
            if (one && !(await store.code.repository(account, repository))?.backfillDoneAt)
              assert.equal(one.generation, null, `${repository}: no generation is written while its backfill runs`)
          }
          if (stored.some((one) => one !== undefined))
            assert.ok(
              read.every((one) => one?.readAt),
              "no repository's changes wait behind another's walks",
            )
          if (stored.some((one) => one !== undefined && one.filesStatus !== "none")) {
            assert.ok(
              read.every((one) => one?.readAt),
              "files come after every change is read",
            )
            for (const repository of repositories)
              assert.ok(
                (await store.code.repository(account, repository))?.backfillDoneAt,
                `${repository}: files come after the walks`,
              )
          }
        })
      },
    },
    {
      name: "a branch committed before the last sync and merged after it is stored, its second parent's line too",
      async run() {
        const fixture = await make()
        if (!fixture.faults?.lateMerge) return
        await sync(fixture, fixture.now)
        const { repository, revisions } = await fixture.faults.lateMerge()
        const report = await sync(fixture, fixture.now + MINUTE)
        assertSaved(report, "the sync after the merge")
        for (const revision of revisions)
          assert.ok(
            await fixture.store.code.revision(fixture.account, repository, revision),
            `${repository} ${revision}: a late-merged revision is stored`,
          )
        assert.ok((await fixture.store.code.repository(fixture.account, repository))?.backfillDoneAt)
      },
    },
    {
      name: "a review that moved no updatedAt is stored once reviewsEvery has passed",
      async run() {
        const fixture = await make()
        if (!fixture.faults?.review) return
        await sync(fixture, fixture.now)
        const { repository, change, review } = await fixture.faults.review()
        await sync(fixture, fixture.now + 6 * 3_600_000 + MINUTE)
        const parts = await fixture.store.code.changeParts(fixture.account, repository, change)
        assert.ok(parts?.reviews.includes(review), `${change}: a review read on the clock is stored`)
      },
    },
    {
      name: "a stop between two pages of a change's files keeps the old list",
      async run() {
        const fixture = await make()
        if (!fixture.faults?.touchChange) return
        await sync(fixture, fixture.now)
        const { repository, change } = await fixture.faults.touchChange()
        const before = await fixture.store.code.changeParts(fixture.account, repository, change)
        assert.ok(before && before.files.length > 1, `${change}: the fixture names a change with files over pages`)
        const paths = before.files.map((one) => one.path)
        await stepped(fixture, fixture.now + MINUTE, 500, async () => {
          const now = await fixture.store.code.changeParts(fixture.account, repository, change)
          const held = new Set(now?.files.map((one) => one.path))
          assert.ok(
            paths.every((path) => held.has(path)),
            `${change}: a part read over pages never holds fewer files than before`,
          )
        })
      },
    },
    {
      name: "a parent the host no longer has is given up, and the backfill still ends",
      async run() {
        const fixture = await make()
        if (!fixture.faults?.gc) return
        const { repository } = await fixture.faults.gc()
        const report = await sync(fixture, fixture.now)
        assertSaved(report, "the sync")
        const stored = await fixture.store.code.repository(fixture.account, repository)
        assert.ok(stored?.backfillDoneAt, `${repository}: the backfill is done past a parent the host lost`)
        const counts = await fixture.store.code.queueCounts(fixture.account)
        const mine = counts.find((one) => one.repository === repository)
        assert.equal(mine?.waiting, 0, `${repository}: nothing waits`)
        assert.ok((mine?.givenUp ?? 0) >= 1, `${repository}: the lost parent's walk is given up, for status to name`)
        const again = await sync(fixture, fixture.now + MINUTE)
        assert.equal(again.tasks.failed, 0, "a given-up walk is not read again")
      },
    },
    {
      name: "a change deleted while its read waits is marked deleted and its tasks are dropped",
      async run() {
        const fixture = await make()
        if (!fixture.faults?.removeChange) return
        const { store, account } = fixture
        const [target] = await changesOf(fixture.source)
        assert.ok(target, "the fixture's host holds a change")
        let removed = false
        await stepped(fixture, fixture.now, 500, async () => {
          if (removed) return
          const parts = await store.code.changeParts(account, target.repository, target.change)
          if (parts && parts.readAt === null) {
            await fixture.faults?.removeChange?.(target)
            removed = true
          }
        })
        assert.ok(removed, `${target.change}: the change was stored before its parts were read`)
        const stored = await store.code.change(account, target.repository, target.change)
        assert.ok(stored?.deletedAt, `${target.change}: a change the host lost is marked deleted`)
        const counts = await store.code.queueCounts(account)
        assert.ok(
          counts.every((one) => one.waiting === 0),
          "its tasks are dropped",
        )
      },
    },
    {
      name: "a row removed mid-pass is not marked deleted while it exists, and only its own repository's goes",
      async run() {
        const fixture = await make()
        if (!fixture.faults?.removeDuring) return
        const { store, account } = fixture
        await sync(fixture, fixture.now)
        const all = await changesOf(fixture.source)
        const { repository, removed, skipped } = await fixture.faults.removeDuring()
        await sync(fixture, fixture.now + DAY + MINUTE)
        assert.equal(
          (await store.code.change(account, repository, skipped))?.deletedAt,
          null,
          `${skipped}: a row an offset pass skipped is confirmed, not marked deleted`,
        )
        await sync(fixture, fixture.now + 2 * DAY + 2 * MINUTE)
        assert.ok((await store.code.change(account, repository, removed))?.deletedAt, `${removed}: marked deleted`)
        for (const one of all.filter((change) => change.change !== removed))
          assert.equal(
            (await store.code.change(account, one.repository, one.change))?.deletedAt,
            null,
            `${one.repository} ${one.change}: only the removed row is marked deleted`,
          )
      },
    },
    {
      name: "a part the sign-in cannot read keeps the stored list",
      async run() {
        const fixture = await make()
        if (!fixture.faults?.denyPart) return
        await sync(fixture, fixture.now)
        const { repository, change, part } = await fixture.faults.denyPart()
        const before = await fixture.store.code.changeParts(fixture.account, repository, change)
        const report = await sync(fixture, fixture.now + MINUTE)
        assert.ok(
          report.gaps.some((gap) => gap.part === part),
          `${part}: a refused part is named as a gap`,
        )
        const after = await fixture.store.code.changeParts(fixture.account, repository, change)
        const keyOf = { files: "files", revisions: "revisions", reviews: "reviews", comments: "comments" } as const
        assert.deepEqual(after?.[keyOf[part]], before?.[keyOf[part]], `${change} ${part}: the stored list stays`)
      },
    },
    {
      name: "a repository the sign-in lost marks none of its rows deleted",
      async run() {
        const fixture = await make()
        if (!fixture.faults?.deny) return
        const { store, account } = fixture
        await sync(fixture, fixture.now)
        const all = await changesOf(fixture.source)
        const { repository } = await fixture.faults.deny()
        await sync(fixture, fixture.now + MINUTE)
        await sync(fixture, fixture.now + DAY + 2 * MINUTE)
        for (const one of all.filter((change) => change.repository === repository))
          assert.equal((await store.code.change(account, repository, one.change))?.deletedAt, null)
        assert.equal(
          (await store.code.repository(account, repository))?.status,
          "inaccessible",
          `${repository}: the repositories pass marks it inaccessible, not deleted`,
        )
      },
    },
    {
      name: "a force-push marks the head forced and what it dropped unreachable, and a ref that reaches them clears it",
      async run() {
        const fixture = await make()
        if (!fixture.faults?.forcePush) return
        const { store, account } = fixture
        await sync(fixture, fixture.now)
        const pushed = await fixture.faults.forcePush()
        const report = await sync(fixture, fixture.now + MINUTE)
        assertSaved(report, "the sync after the force-push")
        const ref = await store.code.ref(account, pushed.repository, pushed.ref)
        const ended = ref?.heads.filter((head) => head.endedAt !== null) ?? []
        assert.equal(ended.at(-1)?.forced, true, `${pushed.ref}: the old head is marked forced`)
        for (const revision of pushed.dropped)
          assert.ok(
            (await store.code.revision(account, pushed.repository, revision))?.unreachableAt,
            `${revision}: a revision no live ref reaches is marked unreachable`,
          )
        await pushed.reach()
        await sync(fixture, fixture.now + 2 * MINUTE)
        for (const revision of pushed.dropped)
          assert.equal(
            (await store.code.revision(account, pushed.repository, revision))?.unreachableAt,
            null,
            `${revision}: a ref that reaches it again clears the mark`,
          )
      },
    },
    {
      name: "a deleted ref is marked deleted by the next refs round, keeps its heads, and marks nothing unreachable",
      async run() {
        const fixture = await make()
        if (!fixture.faults?.deleteRef) return
        const { store, account } = fixture
        await sync(fixture, fixture.now)
        const { repository, ref } = await fixture.faults.deleteRef()
        const before = await store.code.ref(account, repository, ref)
        await sync(fixture, fixture.now + MINUTE)
        const after = await store.code.ref(account, repository, ref)
        assert.ok(after?.deletedAt, `${ref}: marked deleted`)
        assert.equal(after?.heads.length, before?.heads.length, `${ref}: its head history stays`)
        assert.ok(
          after?.heads.every((head) => head.endedAt !== null),
          `${ref}: its head ended`,
        )
        const head = before?.heads.at(-1)?.revision
        if (head)
          assert.equal(
            (await store.code.revision(account, repository, head))?.unreachableAt ?? null,
            null,
            `${head}: a ref deleted by a pass marks nothing unreachable`,
          )
      },
    },
  ]
}
