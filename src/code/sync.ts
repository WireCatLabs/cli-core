import { CliError, isCliError } from "@wirecat/cli-base"
import { type BudgetStop, type RunBudget, runBudget } from "../background/budget.js"
import { type Progress, progressOf } from "../background/checkpoints.js"
import type { CodeComment, CodeStream } from "../domain/code.js"
import { syncExpects, syncSaved } from "../runs/sync-progress.js"
import type { CodeQueued, CodeStoredRepository, CodeTask } from "../store/sqlite/code.js"
import type { MessageStore } from "../store/store.js"
import type { AccountKey } from "../store/types.js"
import {
  BudgetSpent,
  type Mode,
  type PassCalls,
  parsed,
  passDue,
  passRound,
  type RoundResult,
  type RoundRun,
  stopping,
  syncRound,
} from "../sync/rounds.js"
import type { CodeCallContext, CodeGap, CodeScope, CodeSource, CodeTruncation } from "./source.js"

const HOUR = 3_600_000
const DAY = 24 * HOUR

/**
 * How long a complete id pass holds before the next (CODE.md, Deletion passes): refs every round, since a wrong mark
 * costs nothing; revisions never, since GitHub keeps every commit; a change's reviews and comments go with its read.
 */
const PASS_EVERY: Partial<Record<CodeStream, number>> = {
  repositories: DAY,
  refs: 0,
  changes: DAY,
  comments: 7 * DAY,
  releases: DAY,
}
const REVIEWS_EVERY = 6 * HOUR
const ROUND_EVERY = HOUR
/**
 * Without `--since-time` a first sync reads `FIRST_FLOOR` back, so it answers soon; each later run whose backfill is
 * done lowers the floor by `FLOOR_STEP` until it reaches `BACKFILL`. A whole history is read only when asked for.
 */
const FIRST_FLOOR = 30 * DAY
const FLOOR_STEP = 30 * DAY
const BACKFILL = 90 * DAY
/** Rows an unstable pass finds unlisted that are confirmed one by one; more holds the pass. */
const MAX_CONFIRMED = 50
/** Comments with a repository-wide pass: a change's own go with its read. */
const PASSED_COMMENTS: readonly CodeComment["kind"][] = ["revision", "release"]
/** The streams read by `changes` before the queue: a change's card queues its parts, a ref's new head its walk. */
const FIRST: readonly CodeStream[] = ["refs", "changes"]
/** After the walks, so a relation from a revision finds it stored: a cursor round never lists it again. */
const AFTER: readonly CodeStream[] = ["reviews", "comments", "releases", "relations"]
const LABEL: Record<CodeStream, string> = {
  repositories: "repository",
  refs: "ref",
  revisions: "revision",
  changes: "change",
  reviews: "review",
  comments: "comment",
  releases: "release",
  relations: "relation",
}
const RESUME = "code:resume"
/** The error a change's 404 leaves on its task: its next read confirms it with `exists`. */
const GONE = "not found: "

/** The sync state a stream's round is kept under: `code:repositories`, `code:changes:<repository external id>`. */
export const codeCursorName = (stream: CodeStream, repository: string | null): string =>
  repository === null ? `code:${stream}` : `code:${stream}:${repository}`

/**
 * The oldest commit time a sync without `--since-time` walks to in this repository: 30 days back on its first run, then
 * 30 more each run after a finished backfill, down to 90. A CLI counts the commits a run has ahead from it.
 */
export const codeHistoryFrom = (
  repository: Pick<CodeStoredRepository, "backfillFrom" | "backfillDoneAt"> | undefined,
  now: number,
): number => {
  if (!repository || repository.backfillFrom === null) return now - FIRST_FLOOR
  if (repository.backfillDoneAt === null) return repository.backfillFrom
  // The store keeps a floor already lower than the step, as `--since-time` left it.
  return Math.min(repository.backfillFrom, Math.max(now - BACKFILL, repository.backfillFrom - FLOOR_STEP))
}

export interface CodeSyncOptions {
  now?: number
  /** List everything again, every id, and the tasks given up: `sync --rescan`. */
  rescan?: boolean
  /** Let a pass the guard holds mark up to this many deleted: `sync --allow-deletions <count>`. */
  allowDeletions?: number
  budget?: RunBudget
  signal?: AbortSignal
  /** The oldest commit time the walks reach (`--since-time`); a lower one than before reads further down. */
  since?: number
  /** How long a complete id pass of a stream holds; see `PASS_EVERY`. */
  passEvery?: Partial<Record<CodeStream, number>>
  /** How often the reviews of open and recently closed changes are read again; 6 hours. */
  reviewsEvery?: number
  /** How often a sync is expected to run, to spread those re-reads over `reviewsEvery`; an hour. */
  roundEvery?: number
}

export interface CodeSyncResult extends RoundResult {
  /** A stream's round, or the queue's drain (`queue`, `files`), which is named only when it fails. */
  stream: CodeStream | "queue" | "files"
  repository: string | null
  state: "partial" | "complete"
  error?: string
}

/** One repository's state after the run, with the queue's length as `remaining`. */
export interface CodeRepositoryProgress {
  repository: string
  status: string
  backfillDone: boolean
  /** Tasks the drain skips until `--rescan`: named as gaps. */
  givenUp: number
  progress: Progress
}

export interface CodeSyncReport {
  provider: string
  account: string
  synced: CodeSyncResult[]
  /** Queued reads this run: pages saved, reads that failed, tasks given up. */
  tasks: { read: number; failed: number; givenUp: number }
  repositories: CodeRepositoryProgress[]
  /** What the sign-in could not read, each once. */
  gaps: CodeGap[]
  truncated: CodeTruncation[]
  complete: boolean
  state: "partial" | "complete"
  stopped?: BudgetStop
  progress: { requests: number; saved: number; steps: number }
}

interface Resume {
  v: 1
  /** Units this round finished. */
  done: string[]
  /** Units whose changes are read and whose id pass is not: the next run goes on with the pass alone. */
  rounded: string[]
  rescan?: true
}

/** `passRound`'s own guard: an empty list, or more than half of ten or more stored rows, holds the pass. */
const guarded = (listed: number, unlisted: number, stored: number) =>
  (listed === 0 && unlisted > 0) || (stored >= 10 && unlisted > stored * 0.5)

const notFound = (error: unknown) => isCliError(error) && error.code === "not_found"
const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * Brings one code host account's copy up to date (docs/dev/CODE.md, syncCode): repositories, then per repository its
 * refs and changes, then the queue across every repository (a change's parts, reviews on a clock, the walks down from
 * new heads and the closing step), then the streams that name revisions, then file lists last. A run that hits its
 * budget stops where it is, saved, and the next goes on there. A stream that fails is named and the rest still sync.
 */
export const syncCode = async (
  source: CodeSource,
  store: MessageStore,
  account: AccountKey,
  options: CodeSyncOptions = {},
): Promise<CodeSyncReport> => {
  syncSaved(0)
  // The code's rows have no total up front: one beside the documents' would read "27 of 1 saved".
  syncExpects(null)
  const now = options.now ?? Date.now()
  const budget = options.budget ?? runBudget()
  const passEvery = { ...PASS_EVERY, ...options.passEvery }
  const reviewsEvery = options.reviewsEvery ?? REVIEWS_EVERY
  const report: CodeSyncReport = {
    provider: source.provider,
    account: account.account,
    synced: [],
    tasks: { read: 0, failed: 0, givenUp: 0 },
    repositories: [],
    gaps: [],
    truncated: [],
    complete: true,
    state: "complete",
    progress: { requests: 0, saved: 0, steps: 0 },
  }
  const said = new Set<string>()
  // Repositories the sign-in was refused this run: nothing in them is swept, bounded or finished.
  const refused = new Set<string>()
  let capped = false
  const context: CodeCallContext = {
    spend: () => {
      const why = budget.take()
      if (why) throw new BudgetSpent(why)
      report.progress.requests += 1
    },
    gap: (gap) => {
      if (gap.part === undefined && gap.scope.repository !== null) refused.add(gap.scope.repository)
      const key = `${gap.stream} ${gap.scope.repository} ${gap.part} ${gap.message}`
      if (said.has(key)) return
      said.add(key)
      report.gaps.push(gap)
    },
    truncated: (truncation) => {
      capped = true
      report.truncated.push(truncation)
    },
  }
  const run: RoundRun = {
    provider: source.provider,
    store,
    account,
    now,
    budget,
    ...(options.signal ? { signal: options.signal } : {}),
    progress: report.progress,
  }
  if (options.rescan) await store.code.rescanQueue(account)
  const resumed = options.rescan ? null : parsed<Resume>((await store.sync.syncState(account, RESUME))?.value)
  const done = new Set(resumed?.done ?? [])
  const rounded = new Set(resumed?.rounded ?? [])
  const mode: Mode = {
    drop: options.rescan === true,
    full: options.rescan === true || resumed?.rescan === true,
    allowed: options.allowDeletions ?? 0,
  }
  const streams = new Set(source.traits.streams)
  const scoped = new Map<CodeStream, string[]>()
  /** The repositories a stream is read in: the source's, stored and active. */
  const repositoriesOf = async (stream: CodeStream) => {
    const known = scoped.get(stream)
    if (known) return known
    const listed: string[] = []
    for (const { repository } of await source.scopes(stream, context)) {
      if (repository === null) continue
      const found = await store.code.repository(account, repository)
      if (found?.record.externalId === repository && found.status === "active" && found.deletedAt === null)
        listed.push(repository)
    }
    scoped.set(stream, listed)
    return listed
  }
  const floors = new Map<string, number>()
  /** A floor lower than the stored one re-opens the walks, as a lower `--since-time` does; a higher one keeps it. */
  const steppedFloor = async (repository: string) =>
    codeHistoryFrom(await store.code.repository(account, repository), now)
  const floorOf = async (repository: string) => {
    const known = floors.get(repository)
    if (known !== undefined) return known
    const floor = await store.code.floor(account, repository, options.since ?? (await steppedFloor(repository)))
    floors.set(repository, floor)
    return floor
  }

  /** The id pass of one stream in one scope: each page marks what it lists, the end sweeps what it did not. */
  const passCalls = (stream: CodeStream, repository: string | null): PassCalls => {
    const kinds: (CodeComment["kind"] | undefined)[] = stream === "comments" ? [...PASSED_COMMENTS] : [undefined]
    const scope: CodeScope = { repository }
    let held = false
    const each = async (body: (kind: { kind?: CodeComment["kind"] }) => Promise<number>) => {
      let sum = 0
      for (const kind of kinds) sum += await body(kind === undefined ? {} : { kind })
      return sum
    }
    const refusedHere = () => repository !== null && refused.has(repository)
    return {
      list: async (page) => {
        const answer = await source.ids(stream, scope, page, context)
        await each((kind) => store.code.markListed(account, stream, repository, answer.items, now, kind))
        return answer
      },
      unread: () => held || refusedHere(),
      count: () => each((kind) => store.code.count(account, stream, repository, kind)),
      sweep: async (listed, started, { dryRun, state }) => {
        const unlisted = () =>
          each((kind) => store.code.sweepUnlisted(account, stream, repository, started, now, { ...kind, dryRun: true }))
        if (dryRun) {
          // Refs are never confirmed: a ref marked deleted by mistake is listed again by the next refs round.
          if (stream === "refs" || source.traits.stablePaging || !source.exists || refusedHere()) return unlisted()
          const found = await unlisted()
          if (found === 0) return 0
          // Confirming writes at once, so a pass the guard will hold, or the owner let through, confirms nothing.
          if (
            found <= mode.allowed ||
            guarded(listed.length, found, await each((kind) => store.code.count(account, stream, repository, kind)))
          )
            return found
          held = !(await confirm(started))
          return unlisted()
        }
        let swept = 0
        for (const [at, kind] of kinds.entries())
          swept += await store.code.sweepUnlisted(account, stream, repository, started, now, {
            ...(kind === undefined ? {} : { kind }),
            ...(state && at === kinds.length - 1 ? { state } : {}),
          })
        return swept
      },
    }
    /** Offset pages skip a row when one before it goes mid-pass: what the pass missed is asked about one by one. */
    async function confirm(started: number): Promise<boolean> {
      const exists = source.exists?.bind(source)
      if (!exists) return true
      for (const kind of kinds) {
        const ids = await store.code.unlisted(account, stream, repository, started, {
          limit: MAX_CONFIRMED + 1,
          ...(kind === undefined ? {} : { kind }),
        })
        if (ids.length > MAX_CONFIRMED) return false
        for (const id of ids) {
          const why = budget.take()
          if (why) throw new BudgetSpent(why)
          report.progress.requests += 1
          const only = kind === undefined ? {} : { kind }
          // Each answer is saved at once, so a run stopped mid-confirmation does not ask the same row again.
          if (await exists(stream, scope, id, context))
            await store.code.markListed(account, stream, repository, [id], now, only)
          else if (!refusedHere()) await store.code.markGone(account, stream, repository, [id], now, only)
        }
      }
      return true
    }
  }

  /** One stream in one scope: its changes since the cursor, then its id pass when due. */
  const round = async (stream: CodeStream, repository: string | null): Promise<BudgetStop | null> => {
    const key = codeCursorName(stream, repository)
    const result: CodeSyncResult = {
      stream,
      repository,
      round: "full",
      reset: false,
      state: "partial",
      saved: 0,
      unlisted: 0,
    }
    report.synced.push(result)
    const scope: CodeScope = { repository }
    let stop: BudgetStop | null = null
    try {
      if (repository !== null) await floorOf(repository)
      if (!rounded.has(key))
        stop = await stopping(() =>
          syncRound(
            run,
            key,
            LABEL[stream],
            result,
            mode,
            async (from, page) => {
              const answer = await source.changes(stream, scope, from, page, context)
              // A cursor moved past a refused read would skip what changed while the sign-in could not see it.
              if (repository !== null && refused.has(repository))
                throw new CliError("provider_error", `${source.provider} refused repository ${repository}`)
              return answer
            },
            (items, state) => store.code.save(account, stream, repository, items, now, state),
          ),
        )
      const every = passEvery[stream]
      if (!stop && every !== undefined && (await passDue(run, key, mode, every))) {
        rounded.add(key)
        // A ref marked deleted by mistake loses nothing and is listed again next round: refs are never held.
        const guard = stream === "refs" ? { ...mode, allowed: Number.POSITIVE_INFINITY } : mode
        stop = await stopping(() => passRound(run, key, LABEL[stream], result, guard, passCalls(stream, repository)))
      }
    } catch (error) {
      rounded.delete(key)
      result.error = message(error)
      report.complete = false
      report.state = "partial"
      return null
    }
    if (stop) {
      if (rounded.has(key)) result.pass ??= "partial"
      return stop
    }
    result.state = "complete"
    rounded.delete(key)
    done.add(key)
    return null
  }

  /** Tasks this run read and that failed or wait on a refused repository: read again next run, not now. */
  const skip: number[] = []
  const outsideChanges = source.traits.revisionFiles === "outside-changes"
  /** Reads queued tasks up to `upTo`, oldest first across every repository, each page saved with the task. */
  const drain = async (upTo: CodeTask): Promise<BudgetStop | null> => {
    let last = ""
    for (;;) {
      const queued = await store.code.nextQueued(account, { upTo, skip })
      if (!queued) return null
      if (refused.has(queued.repository)) {
        skip.push(queued.id)
        continue
      }
      // The same page twice means the store did not move the task on: reading on would spin.
      const at = `${queued.id} ${queued.part} ${queued.page}`
      if (at === last) throw new CliError("invalid_response", `queued task ${queued.id} did not move on`)
      last = at
      if (outsideChanges && (await store.code.dropCoveredFiles(account, queued))) continue
      const why = budget.take()
      if (why) return why
      report.progress.requests += 1
      try {
        await readQueued(queued)
        if (refused.has(queued.repository)) skip.push(queued.id)
      } catch (error) {
        if (error instanceof BudgetSpent) return error.why
        skip.push(queued.id)
        await failed(queued, error)
      }
      report.progress.steps += 1
      if (options.signal?.aborted) return "cancelled"
    }
  }

  const readQueued = async (queued: CodeQueued) => {
    const scope: CodeScope = { repository: queued.repository }
    capped = false
    const end = (answer: { hasMore: boolean; nextCursor?: string }) => ({
      ...(answer.hasMore && answer.nextCursor !== undefined ? { next: answer.nextCursor } : {}),
      ...(capped ? { truncated: true } : {}),
    })
    let saved: number
    if (queued.task === "walk") {
      const answer = await source.walk(scope, queued.externalId, await floorOf(queued.repository), queued.page, context)
      if (refused.has(queued.repository)) return
      saved = await store.code.saveWalk(account, queued, answer.items, end(answer).next, now)
    } else if (queued.task === "files") {
      const answer = await source.files(scope, queued.externalId, queued.page, context)
      if (refused.has(queued.repository)) return
      saved = await store.code.saveFiles(account, queued, answer.items, end(answer), now)
    } else if (queued.error?.startsWith(GONE) && source.exists) {
      if ((await source.exists("changes", scope, queued.externalId, context)) || refused.has(queued.repository)) {
        await store.code.failQueued(account, queued.id, "the change answered 404 but is still listed", now)
        skip.push(queued.id)
        return
      }
      await store.code.removeChange(account, queued.repository, queued.externalId, now)
      saved = 1
    } else {
      const part = queued.part ?? "files"
      const answer = await source.part(scope, queued.externalId, part, queued.page, context)
      if (refused.has(queued.repository)) return
      saved = await store.code.savePart(account, queued, answer.items, end(answer), now)
    }
    report.tasks.read += 1
    report.progress.saved += saved
    syncSaved(saved)
  }

  /**
   * A read that failed: a walk from a revision the host no longer has is given up at once and becomes a boundary; a
   * change it no longer has is confirmed and marked deleted; anything else counts an attempt.
   */
  const failed = async (queued: CodeQueued, error: unknown) => {
    report.tasks.failed += 1
    const why = message(error)
    if (notFound(error) && queued.task === "walk") {
      await store.code.walkGone(account, queued, why, now)
      report.tasks.givenUp += 1
      return
    }
    // A change's 404 is confirmed by the task's next read, so a run of one request still gets there.
    const gone = notFound(error) && (queued.task === "change" || queued.task === "reviews")
    if (queued.attempts + 1 >= 3) report.tasks.givenUp += 1
    await store.code.failQueued(account, queued.id, gone ? `${GONE}${why}` : why, now)
  }

  /** Reviews on a clock, then changes, walks and the closing step until no walk is left, then each round's end. */
  const queue = async (): Promise<BudgetStop | null> => {
    await store.code.queueReviews(account, now, {
      every: reviewsEvery,
      share: Math.min(1, (options.roundEvery ?? ROUND_EVERY) / reviewsEvery),
    })
    const repositories = streams.has("revisions") ? await repositoriesOf("revisions") : []
    for (;;) {
      const stop = await stopping(() => drain("walk"))
      if (stop) return stop
      let queuedMore = 0
      for (const repository of repositories) {
        if (refused.has(repository)) continue
        await floorOf(repository)
        const end = await store.code.finishRound(account, repository, now, { graph: source.traits.graph })
        queuedMore += end.queued
      }
      if (queuedMore === 0) return null
    }
  }

  /** The queue and the files, which are no round of a stream: a failure is named and the run goes on. */
  const unit = async (step: "queue" | "files", body: () => Promise<BudgetStop | null>): Promise<BudgetStop | null> => {
    const name = `code:${step}`
    if (done.has(name)) return null
    try {
      const stop = await stopping(body)
      if (!stop) done.add(name)
      return stop
    } catch (error) {
      report.complete = false
      report.state = "partial"
      report.synced.push({
        stream: step,
        repository: null,
        round: "changes",
        reset: false,
        state: "partial",
        saved: 0,
        unlisted: 0,
        error: message(error),
      })
      return null
    }
  }
  const perRepository = (list: readonly CodeStream[]) => async () => {
    for (const stream of list.filter((one) => streams.has(one)))
      for (const repository of await repositoriesOf(stream)) {
        if (done.has(codeCursorName(stream, repository))) continue
        const stop = await round(stream, repository)
        if (stop) return stop
      }
    return null
  }
  const steps: (() => Promise<BudgetStop | null>)[] = [
    async () =>
      streams.has("repositories") && !done.has(codeCursorName("repositories", null))
        ? round("repositories", null)
        : null,
    perRepository(FIRST),
    () => unit("queue", queue),
    perRepository(AFTER),
    () => unit("files", () => drain("files")),
  ]
  for (const step of steps) {
    const stop = await step()
    if (stop) {
      report.stopped = stop
      report.complete = false
      report.state = "partial"
      break
    }
  }
  await store.sync.applyDelta(account, {
    state: {
      [RESUME]: report.stopped
        ? JSON.stringify({
            v: 1,
            done: [...done],
            rounded: [...rounded],
            ...(mode.full ? { rescan: true } : {}),
          } satisfies Resume)
        : "null",
    },
  })
  if (!report.stopped) await linkSelf(source, store, account, budget, report)
  report.repositories = await progressOfRepositories(store, account, now)
  return report
}

const SELF = "code:self"

/** The sign-in's own user is the owner: asked once within the run's budget, then kept. A refusal only skips it. */
const linkSelf = async (
  source: CodeSource,
  store: MessageStore,
  account: AccountKey,
  budget: RunBudget,
  report: CodeSyncReport,
) => {
  let id = (await store.sync.syncState(account, SELF))?.value
  if (!id && source.self && !budget.take()) {
    report.progress.requests += 1
    try {
      id = await source.self()
      await store.sync.setSyncState(account, SELF, id)
    } catch {
      return
    }
  }
  if (id) await store.people.linkToOwnerByRule({ provider: account.provider, id })
}

const progressOfRepositories = async (
  store: MessageStore,
  account: AccountKey,
  now: number,
): Promise<CodeRepositoryProgress[]> => {
  const counts = await store.code.queueCounts(account)
  const found: CodeRepositoryProgress[] = []
  for (const count of counts) {
    const repository = await store.code.repository(account, count.repository)
    if (!repository || repository.deletedAt !== null) continue
    const backfillDone = repository.backfillDoneAt !== null
    found.push({
      repository: count.repository,
      status: repository.status,
      backfillDone,
      givenUp: count.givenUp,
      progress: progressOf({
        job: `code:${repository.record.fullName}`,
        profile: account.account,
        done: 0,
        total: count.waiting,
        complete: count.waiting === 0 && (backfillDone || repository.backfillFrom === null),
        ...(repository.backfillDoneAt === null ? {} : { updatedAt: new Date(repository.backfillDoneAt).toISOString() }),
        now: new Date(now),
      }),
    })
  }
  return found
}
