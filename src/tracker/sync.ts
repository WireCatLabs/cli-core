import { CliError } from "@wirecat/cli-base"
import { type BudgetStop, type RunBudget, runBudget } from "../background/budget.js"
import { TRACKER_KINDS, type TrackerKind } from "../domain/tracker.js"
import { syncSaved } from "../runs/sync-progress.js"
import type { MessageStore } from "../store/store.js"
import type { AccountKey } from "../store/types.js"
import {
  BudgetSpent,
  type Mode,
  parsed,
  passDue,
  passedAt,
  passName,
  passRound,
  type RoundRun,
  stopping,
  syncRound,
} from "../sync/rounds.js"
import type { TrackerCallContext, TrackerGap, TrackerSource } from "./source.js"
import { syncTrackerTasks, type TrackerTaskChanges } from "./tasks.js"

const DAY = 86_400_000

/** The sync state a kind's round is kept under; a scoped kind's is one per container. */
export const trackerCursorName = (kind: TrackerKind, scope?: string): string =>
  scope === undefined ? `tracker:${kind}` : `tracker:${kind}@${scope}`
const GAPS = "tracker:gaps"
const RESUME = "tracker:resume"
/** The containers the last sync read, and those it read once and the owner took out of scope since. */
const SCOPES = "tracker:scopes"
/** The signed-in user's id: an account is one sign-in, so it never changes once read. */
const SELF = "tracker:self"

export interface TrackerSyncOptions {
  now?: number
  /** List everything again and every id, dropping a round in progress: `sync --rescan`. */
  rescan?: boolean
  /** Let a pass the guard holds mark up to this many deleted: `sync --allow-deletions <count>`. */
  allowDeletions?: number
  /** Asked before every request; without one the run goes until every kind is done. */
  budget?: RunBudget
  signal?: AbortSignal
  /** How long a complete id pass holds before the next one; a day when absent. */
  passEvery?: number
}

export interface TrackerSyncResult {
  kind: TrackerKind
  /** The container this round read, for a scoped kind (`TrackerSourceTraits.scoped`). */
  scope?: string
  /** `full`: everything was listed; `changes`: only what changed since the cursor. */
  round: "full" | "changes"
  /** The cursor was dead, so the round became a full one. */
  reset: boolean
  state: "partial" | "complete"
  /** Rows that changed in the copy: new, different, or deleted or back again. A row read again as it was is not. */
  saved: number
  /** Rows the tracker gave that have no place in the copy, when there were any: a comment on a project, not an issue. */
  left_out?: number
  /** Rows a complete id pass did not list, now marked deleted. */
  unlisted: number
  /**
   * `complete`: a full list of ids arrived; `partial`: it stopped and goes on next run; `held`: it would mark too many
   * deleted, or the sign-in could not read all of the kind, so nothing was. Absent: none was due.
   */
  pass?: "complete" | "partial" | "held"
  /** Why the pass was held, and how to let it through. */
  held?: string
  /** Set when the kind failed; its cursor stays at its last saved page. */
  error?: string
}

/**
 * A scoped tracker's containers, as this sync left them. `read`: the ones it reads now. `refused`: read now, but the
 * sign-in was refused some of a container this run (gone, or out of its reach), so no row of it was marked deleted.
 * `removed`: read once and since taken out of scope by the owner; their rows are kept as they were, never marked
 * deleted for it.
 */
export interface TrackerScopes {
  read: string[]
  refused: string[]
  removed: string[]
}

export interface TrackerSyncReport {
  provider: string
  account: string
  synced: TrackerSyncResult[]
  /** What the sign-in could not read, each once. */
  gaps: TrackerGap[]
  /** Every kind finished its round and none failed. */
  complete: boolean
  state: "partial" | "complete"
  stopped?: BudgetStop
  progress: { requests: number; saved: number; steps: number }
  /**
   * When the id pass that finds deleted rows last ran for every kind (`null` before the first) and when it is next due:
   * a sync between them finds no deletion.
   */
  deletions: { checked: string | null; due: string }
  /** Present for a tracker read one container at a time. */
  scopes?: TrackerScopes
  /**
   * The owner's tasks from issues assigned to the signed-in user, brought in line with the copy. Absent when the
   * tracker cannot name its user or the run was cancelled; `skipped` says why they were left as they were.
   */
  tasks?: TrackerTaskChanges | { skipped: string }
}

interface Run extends RoundRun {
  source: TrackerSource
  context: TrackerCallContext
  report: TrackerSyncReport
}

/** One round: a kind, or a scoped kind in one container. `swept`: whether its id pass may mark rows deleted. */
interface Unit {
  kind: TrackerKind
  scope?: string
  key: string
  swept: boolean
}

const unitKey = (kind: TrackerKind, scope?: string) => (scope === undefined ? kind : `${kind}@${scope}`)

interface ScopeState {
  v: 1
  read: string[]
  out: string[]
}

/**
 * Brings one tracker account's copy up to date: each kind's changes since its cursor, then, once a day, a pass over
 * every id that marks deleted what the tracker no longer has. A run that hits its budget stops where it is, saved,
 * and the next one goes on from there. A kind that fails is named and the others still sync.
 *
 * A tracker read one container at a time (`traits.scoped`, `scopes()`) has a round and an id pass per kind and
 * container. A pass marks deleted only rows of its own container, and only after it listed that container in full
 * with no refusal; a container the owner took out of scope is never swept, and its cursors start over when it is back.
 */
export const syncTracker = async (
  source: TrackerSource,
  store: MessageStore,
  account: AccountKey,
  options: TrackerSyncOptions = {},
): Promise<TrackerSyncReport> => {
  syncSaved(0)
  const now = options.now ?? Date.now()
  const budget = options.budget ?? runBudget()
  const passEvery = options.passEvery ?? DAY
  const report: TrackerSyncReport = {
    provider: source.provider,
    account: account.account,
    synced: [],
    gaps: [],
    complete: true,
    state: "complete",
    progress: { requests: 0, saved: 0, steps: 0 },
    deletions: { checked: null, due: new Date(now).toISOString() },
  }
  const said = new Set<string>()
  // The rounds, and the containers, the sign-in refused something in this run: their passes mark nothing.
  const refused = new Set<string>()
  const refusedScopes = new Set<string>()
  let current: Unit | undefined
  const context: TrackerCallContext = {
    spend: () => {
      const why = budget.take()
      if (why) throw new BudgetSpent(why)
      report.progress.requests += 1
    },
    gap: (gap) => {
      if (current) refused.add(current.key)
      if (current?.scope !== undefined) refusedScopes.add(current.scope)
      const key = `${gap.kind} ${gap.message}`
      if (said.has(key)) return
      said.add(key)
      report.gaps.push(gap)
    },
  }
  const run: Run = {
    provider: source.provider,
    source,
    store,
    account,
    now,
    budget,
    ...(options.signal ? { signal: options.signal } : {}),
    progress: report.progress,
    report,
    context,
  }
  const kinds = TRACKER_KINDS.filter((one) => source.traits.kinds.includes(one))
  const scopedKinds = new Set(source.traits.scoped ?? [])
  if (scopedKinds.size > 0 && !source.scopes)
    throw new CliError("invalid_response", `${source.provider} reads kinds one container at a time but names none`)
  const scopes = scopedKinds.size > 0 && source.scopes ? await source.scopes(context) : undefined
  const before = parsed<ScopeState>((await store.sync.syncState(account, SCOPES))?.value)
  const left = scopes ? (before?.read ?? []).filter((one) => !scopes.includes(one)) : []
  const out = scopes ? [...new Set([...(before?.out ?? []), ...left])].filter((one) => !scopes.includes(one)) : []
  // Every sync, not only when a container leaves: a store an older build synced holds containers out with no mark,
  // and one it brought back still marked.
  if (scopes)
    await store.tracker.scopeOut(account, [...scopedKinds], out, now, {
      [SCOPES]: JSON.stringify({ v: 1, read: scopes, out } satisfies ScopeState),
      // A container back in scope is listed from nothing: its old cursor would skip what changed while it was out.
      ...Object.fromEntries(
        left.flatMap((scope) =>
          [...scopedKinds].flatMap((kind) => [
            [trackerCursorName(kind, scope), "null"],
            [passName(trackerCursorName(kind, scope)), "null"],
          ]),
        ),
      ),
    })
  const units: Unit[] = kinds.flatMap((kind) =>
    scopes && scopedKinds.has(kind)
      ? scopes.map((scope) => ({ kind, scope, key: unitKey(kind, scope), swept: true }))
      : // A kind read across containers cannot tell a deleted row from one of a container taken out of scope.
        [{ kind, key: unitKey(kind), swept: scopes === undefined }],
  )
  // A budget smaller than the kinds would spend itself re-reading the finished ones: a run that stopped leaves the kinds
  // it finished, and the next one goes on with the rest.
  const resumed = options.rescan
    ? null
    : parsed<{ v: 1; done: string[]; rescan?: true }>((await store.sync.syncState(account, RESUME))?.value)
  const done = new Set(resumed?.done ?? [])
  // A stopped rescan goes on as one: the kinds it had not reached still get their full list and their id pass.
  const mode: Mode = {
    drop: options.rescan === true,
    full: options.rescan === true || resumed?.rescan === true,
    allowed: options.allowDeletions ?? 0,
  }
  // The kinds this run skips keep the gaps the runs that read them recorded.
  if (resumed)
    for (const gap of await trackerGapsOf(store, account))
      if (done.has(gap.kind) || (gap.scope !== undefined && done.has(unitKey(gap.kind, gap.scope)))) {
        said.add(`${gap.kind} ${gap.message}`)
        report.gaps.push(gap)
      }
  for (const unit of units.filter((one) => !done.has(one.key))) {
    const { kind, scope } = unit
    const result: TrackerSyncResult = {
      kind,
      ...(scope === undefined ? {} : { scope }),
      round: "full",
      reset: false,
      state: "partial",
      saved: 0,
      unlisted: 0,
    }
    report.synced.push(result)
    current = unit
    const called = scope === undefined ? context : { ...context, scope }
    const name = trackerCursorName(kind, scope)
    let stop: BudgetStop | null
    try {
      stop = await stopping(() =>
        syncRound(
          run,
          name,
          kind,
          result,
          mode,
          (from, page) => source.changes(kind, from, page, called),
          (items, state) => store.tracker.save(account, kind, items, run.now, state),
        ),
      )
      if (!stop && unit.swept && (await passDue(run, name, mode, passEvery)))
        stop = await stopping(() =>
          passRound(run, name, kind, result, mode, {
            list: (page) => source.ids(kind, page, called),
            unread: () => (scope === undefined ? report.gaps.some((gap) => gap.kind === kind) : refused.has(unit.key)),
            count: () => store.tracker.count(account, kind, scope),
            sweep: (listed, started, { dryRun, state }) =>
              store.tracker.removeUnlisted(account, kind, listed, started, run.now, {
                ...(dryRun ? { dryRun } : {}),
                ...(state ? { state } : {}),
                ...(scope === undefined ? {} : { scope }),
              }),
          }),
        )
    } catch (error) {
      result.error = error instanceof Error ? error.message : String(error)
      report.complete = false
      report.state = "partial"
      continue
    } finally {
      current = undefined
    }
    if (stop) {
      report.stopped = stop
      report.complete = false
      report.state = "partial"
      break
    }
    result.state = "complete"
    done.add(unit.key)
  }
  if (scopes)
    report.scopes = {
      read: scopes,
      refused: scopes.filter((scope) => refusedScopes.has(scope)),
      removed: out,
    }
  await store.sync.applyDelta(account, {
    state: {
      [RESUME]: report.stopped
        ? JSON.stringify({ v: 1, done: [...done], ...(mode.full ? { rescan: true } : {}) })
        : "null",
      [GAPS]: JSON.stringify(report.gaps),
    },
  })
  const passes = await Promise.all(
    units.filter((unit) => unit.swept).map((unit) => passedAt(run, trackerCursorName(unit.kind, unit.scope))),
  )
  const checked = passes.reduce((least, one) => Math.min(least, one), passes[0] ?? 0)
  if (checked > 0)
    report.deletions = { checked: new Date(checked).toISOString(), due: new Date(checked + passEvery).toISOString() }
  if (source.self && source.traits.kinds.includes("issue") && report.stopped !== "cancelled")
    report.tasks = await ownTasks(run, source.self.bind(source))
  // Only the id a sync already keeps: asking the tracker here would spend a request outside the run's budget.
  const self = await trackerSelfOf(store, account)
  if (self && report.stopped !== "cancelled")
    await store.people.linkToOwnerByRule({ provider: account.provider, id: self })
  if (source.traits.kinds.includes("team") && report.stopped !== "cancelled") await store.mentions.readNewTrackerKeys()
  return report
}

const ownTasks = async (
  run: Run,
  self: (context?: TrackerCallContext) => Promise<string>,
): Promise<TrackerTaskChanges | { skipped: string }> => {
  const { store, account, budget, report } = run
  let id = (await store.sync.syncState(account, SELF))?.value
  if (!id) {
    const spent = `the run's budget was spent before ${run.source.provider} named the signed-in user`
    if (budget.take()) return { skipped: spent }
    report.progress.requests += 1
    try {
      id = await self(run.context)
    } catch (error) {
      return { skipped: error instanceof BudgetSpent ? spent : error instanceof Error ? error.message : String(error) }
    }
    await store.sync.setSyncState(account, SELF, id)
  }
  try {
    return await syncTrackerTasks(store, account, id, { now: run.now })
  } catch (error) {
    // The copy is saved by now: a task that cannot be written must not fail the sync that saved it.
    return { skipped: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * The sign-in's own user id, as a sync keeps it; asked of the tracker once when none is kept yet. `undefined` when the
 * tracker cannot say: then every user is somebody else.
 */
export const trackerSelfOf = async (
  store: MessageStore,
  account: AccountKey,
  source?: TrackerSource,
): Promise<string | undefined> => {
  const kept = (await store.sync.syncState(account, SELF))?.value
  if (kept || !source?.self) return kept || undefined
  const id = await source.self()
  await store.sync.setSyncState(account, SELF, id)
  return id
}

/** The gaps the account's last sync recorded; none before its first. */
export const trackerGapsOf = async (store: MessageStore, account: AccountKey): Promise<TrackerGap[]> => {
  try {
    const found = JSON.parse((await store.sync.syncState(account, GAPS))?.value ?? "[]") as unknown
    return Array.isArray(found) ? (found as TrackerGap[]) : []
  } catch {
    return []
  }
}
