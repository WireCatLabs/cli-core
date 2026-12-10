import { CliError } from "@wirecat/cli-base"
import { type BudgetStop, type RunBudget, runBudget } from "../background/budget.js"
import { progressLine, progressOf } from "../background/checkpoints.js"
import {
  CRM_KINDS,
  type CrmActivity,
  type CrmItem,
  type CrmKind,
  type CrmScope,
  isCrmUserId,
  isItemKind,
  normalCrmUserId,
} from "../domain/crm.js"
import { DEAL_KINDS, type DealKind } from "../domain/deals.js"
import { isCliFailure } from "../errors/failures.js"
import { syncSaved } from "../runs/sync-progress.js"
import type { CrmContactsRemoved, CrmRelationIssue, CrmSaved, CrmSkipped } from "../store/sqlite/crm.js"
import { crmIdentityId } from "../store/sqlite/crm-rows.js"
import { crmSettingKey } from "../store/sqlite/crm-settings.js"
import type { MessageStore } from "../store/store.js"
import type { AccountKey } from "../store/types.js"
import { ungroupedHint } from "./group-hint.js"
import {
  CrmBudgetSpent as BudgetSpent,
  type CrmCallContext,
  type CrmGap,
  type CrmPage,
  type CrmSource,
} from "./source.js"
import { recordCrmViewer } from "./viewer.js"

const DAY = 86_400_000
/** A row the CRM changed this close to the id pass's start may be newer than the list, by the two clocks' skew. */
const CLOCK_MARGIN = 60 * 60_000
/** An id pass that would mark more than this share of a kind deleted is held: a CRM that lost its rights lists none. */
const MOST_UNLISTED = 0.5
/** Below this many stored rows a pass may empty a kind: a small CRM really may lose half its deals. */
const GUARDED_FROM = 10

/** A round of changes that stopped before its last page: the next run goes on from its page with the same cursor. */
interface PendingRound {
  from: string | null
  page: string | null
  reset: boolean
}

/** A list of every id that stopped before its end: the ids it has seen, and its next page. */
interface PendingPass {
  page: string | null
  startedAt: number
  seen: string[]
  /** The adapter said, on a page of this pass, that it could not read the whole kind. */
  unread?: true
}

/** What the engine keeps per kind in `store.sync` under `crm:<kind>`. */
export interface CrmCursor {
  v: 1
  /** The CRM's cursor after the last finished round; `null` before the first. */
  token: string | null
  round: PendingRound | null
  /** Rows saved by the round in progress, or by the last one. */
  done: number
  updatedAt: number | null
  pass: PendingPass | null
  /** When the last complete id pass started; 0 before the first. */
  passAt: number
  /** Of a deal or lead: the scope the copy is read under, `all` or `mine:<user ids>`; absent, `all`, as before scopes. */
  scope?: string
  /** The copy still holds stored rows outside `scope`: a held narrowing, done once the owner sets the scope. */
  narrowing?: true
}

const isToken = (value: unknown): value is string | null => value === null || typeof value === "string"

export const parseCrmCursor = (value: string | null | undefined): CrmCursor | null => {
  if (value == null) return null
  try {
    const cursor = JSON.parse(value) as Partial<CrmCursor> | null
    if (cursor?.v !== 1 || !isToken(cursor.token) || typeof cursor.done !== "number") return null
    const round = cursor.round
    const pass = cursor.pass
    if (round != null && (!isToken(round.from) || !isToken(round.page) || typeof round.reset !== "boolean")) return null
    if (
      pass != null &&
      (!isToken(pass.page) ||
        typeof pass.startedAt !== "number" ||
        !Array.isArray(pass.seen) ||
        pass.seen.some((id) => typeof id !== "string") ||
        (pass.unread !== undefined && pass.unread !== true))
    )
      return null
    return {
      v: 1,
      token: cursor.token,
      round: round ?? null,
      done: cursor.done,
      updatedAt: typeof cursor.updatedAt === "number" ? cursor.updatedAt : null,
      pass: pass ?? null,
      passAt: typeof cursor.passAt === "number" ? cursor.passAt : 0,
      ...(typeof cursor.scope === "string" ? { scope: cursor.scope } : {}),
      ...(cursor.narrowing === true ? { narrowing: true as const } : {}),
    }
  } catch {
    return null
  }
}

export const cursorName = (kind: CrmKind): string => `crm:${kind}`

export interface CrmSyncOptions {
  now?: number
  /** List everything again and every id, dropping a round in progress: `sync --rescan`. */
  rescan?: boolean
  /** Let a pass the guard holds mark up to this many deleted: `sync --allow-deletions <count>`. */
  allowDeletions?: number
  /** Asked before every request to the CRM; without one the run goes until every kind is done. */
  budget?: RunBudget
  /** Checked after every request: a cancelled run stops and keeps what it saved. */
  signal?: AbortSignal
  /** How long a complete id pass holds before the next one; a day when absent. */
  passEvery?: number
}

/** Something a run could not do that the owner should know: an item not kept, or a deletion held back. */
export interface CrmSyncIssue {
  /** `user`: the account's users and departments. */
  kind: CrmKind | "user"
  reason:
    | CrmSkipped["reason"]
    | CrmRelationIssue["reason"]
    | "crm.unlisted-held"
    | "crm.narrowing-held"
    | "crm.unassigned-dropped"
    | "crm.not-reported"
    | "crm.pending-dropped"
    | "crm.activities-failed"
    | "crm.activities-unlisted-held"
    | "crm.stage-history-failed"
  message: string
  externalId?: string
}

export interface CrmSyncResult {
  kind: CrmKind
  /** `full`: everything was listed; `changes`: only what changed since the cursor. */
  round: "full" | "changes"
  /** The cursor was dead, so the round became a full one. */
  reset: boolean
  state: "partial" | "complete"
  saved: number
  /** Rows the CRM said it deleted, now marked deleted. */
  removed: number
  /** Rows a complete id pass did not list, now marked deleted. */
  unlisted: number
  /** Rows that changed and left the scope, such as a deal given to another user, now marked deleted. */
  outOfScope: number
  /** A narrowing waits for the owner: rows outside the scope are not saved, and the stored ones are kept. */
  held?: true
  /** `complete`: a full list of ids arrived; `partial`: it stopped and goes on next run; `held`: it would mark too many. */
  pass?: "complete" | "partial" | "held"
  /** Set when the kind failed; its cursor stays at its last saved page. */
  error?: string
  /** Set when the kind failed on this setting's value: changing it, not running sync again, fixes it. */
  setting?: string
}

export interface CrmSyncReport {
  provider: string
  account: string
  /** Pipelines read this run, both kinds. */
  pipelines: number
  /** Users read this run; absent when the CRM cannot list them. */
  users?: number
  /** The deals and leads this run copied: `also` when it names anyone, else `self`; `all` when the CRM names none. */
  scope: CrmScope
  /** Relationships left out because the owner removed or rejected that very one, role included. */
  skippedOwnerRejected: number
  /** After a complete run that narrowed the copy or listed it again under `mine`: the contacts outside it, removed. */
  contactsRemoved?: CrmContactsRemoved
  /** Organizations merged with another source's by an identifier or a name plus a signal, and merges proposed. */
  organizations?: { merged: number; proposed: number }
  synced: CrmSyncResult[]
  issues: CrmSyncIssue[]
  /** Every kind finished its round and none failed. */
  complete: boolean
  state: "partial" | "complete"
  stopped?: BudgetStop
  progress: {
    /** Requests made to the CRM. */
    requests: number
    saved: number
    /** Pages saved: 0 means this run moved nothing on. */
    steps: number
  }
  /** With the `activities` setting on: what this run read of the activities and tasks on kept deals and leads. */
  activities?: {
    saved: number
    outOfScope: number
    /** Ones the CRM said it deleted, or a full list no longer named, now marked deleted. */
    removed: number
    state: "partial" | "complete"
  }
  hint?: string
  /**
   * On the first sync of an account no saved group lists: how to add it to a work group. Not `next`, which in an answer
   * is the list of steps to run.
   */
  groupHint?: string
}

const CONTINUE = "run sync again to continue"

const fresh = (): CrmCursor => ({ v: 1, token: null, round: null, done: 0, updatedAt: null, pass: null, passAt: 0 })

const GAPS = "crm:gaps"

/** The gaps the account's last sync recorded; none before its first. */
export const crmGapsOf = async (store: MessageStore, account: AccountKey): Promise<CrmGap[]> => {
  try {
    const value = JSON.parse((await store.sync.syncState(account, GAPS))?.value ?? "[]") as unknown
    return Array.isArray(value) ? (value as CrmGap[]) : []
  } catch {
    return []
  }
}

/** The scope a refusal names, when the adapter put one in its details. */
const scopeOf = (error: unknown): string | undefined => {
  const scope = error instanceof CliError ? (error.details as { scope?: unknown } | undefined)?.scope : undefined
  return typeof scope === "string" && scope ? scope : undefined
}

const refusal = (kind: CrmGap["kind"], consequence: string, error: unknown, provider: string): CrmGap => {
  // The adapter's own text may carry a request; only its failure code and scope are copied.
  const code = error instanceof CliError ? error.code : "error"
  const scope = scopeOf(error)
  const message = scope
    ? `${scope} scope missing: ${consequence}`
    : `${provider} did not list ${kind} (${code}): ${consequence}`
  return { kind, reason: "refused", code, ...(scope ? { scope } : {}), message }
}

interface Run {
  source: CrmSource
  scope: CrmScope
  /** The owner set `scope` (not the default): a narrowing is what they asked for, however much it removes. */
  scopeSet: boolean
  store: MessageStore
  account: AccountKey
  now: number
  budget: RunBudget
  signal: AbortSignal | undefined
  report: CrmSyncReport
  /** Pipelines are read again at most once a run, for an item whose stage arrived after they were read. */
  pipelinesReread: Set<DealKind>
  moved: () => void
  gaps: CrmGap[]
  context: CrmCallContext
  unlistedUsers: number
  droppedPending: number
  /** The source's `self()`, linked to the owner once the users are saved. */
  self: string | undefined
}

const readPipelines = async (run: Run, kind: DealKind): Promise<BudgetStop | null> => {
  const why = run.budget.take()
  if (why) return why
  const pipelines = await run.source.pipelines(kind, run.context)
  const { saved, skipped } = await run.store.crm.savePipelines(run.account, kind, pipelines)
  run.report.pipelines += saved
  for (const one of skipped) run.report.issues.push({ kind, ...one })
  return null
}

const noted = (run: Run, kind: CrmSyncIssue["kind"], saved: CrmSaved) => {
  for (const { externalId, ...one } of saved.issues ?? [])
    run.report.issues.push({ kind, ...one, ...(externalId ? { externalId } : {}) })
  run.report.skippedOwnerRejected += saved.skippedOwnerRejected ?? 0
  run.unlistedUsers += saved.unlistedUsers ?? 0
  run.droppedPending += saved.droppedPending ?? 0
}

/**
 * The account's users and departments, listed whole each run: before deals, so a deal's owner is a person. A CRM that
 * cannot list departments says so, and no reporting line is touched.
 */
const readUsers = async (run: Run): Promise<BudgetStop | null> => {
  const { source } = run
  const gap = (one: CrmGap) => {
    run.gaps.push(one)
    run.report.issues.push({ kind: "user", reason: "crm.not-reported", message: one.message })
  }
  if (!source.users) {
    run.gaps.push({
      kind: "users",
      reason: "not-listed",
      message: `${source.provider} lists no users: deal owners, employees and reporting lines are unknown`,
    })
    return null
  }
  const why = run.budget.take()
  if (why) return why
  let users: Awaited<ReturnType<NonNullable<CrmSource["users"]>>>
  try {
    users = await source.users(run.context)
  } catch (error) {
    if (run.signal?.aborted || error instanceof BudgetSpent) throw error
    gap(refusal("users", "nothing stored about them changed", error, source.provider))
    return null
  }
  let departments: Awaited<ReturnType<NonNullable<CrmSource["departments"]>>> | undefined
  if (!source.departments)
    gap({
      kind: "departments",
      reason: "not-listed",
      message: `${source.provider} lists no departments: who reports to whom is unknown`,
    })
  else {
    const stop = run.budget.take()
    if (stop) return stop
    try {
      departments = await source.departments(run.context)
    } catch (error) {
      if (run.signal?.aborted || error instanceof BudgetSpent) throw error
      gap(refusal("departments", "reporting lines unknown", error, source.provider))
    }
  }
  noted(run, "user", await run.store.crm.saveUsers(run.account, users, departments))
  run.report.users = users.length
  if (!(await run.store.crm.ownerLinkOn(run.account))) return null
  let signedIn = run.self
  // An optional lookup: a spent budget skips the link rather than leaving every kind of the run partial.
  if (signedIn === undefined && source.signedInUser && run.budget.take())
    gap({ kind: "users", reason: "partial", message: "the request budget ran out: no CRM user is linked to you" })
  else if (signedIn === undefined && source.signedInUser) {
    try {
      const id = await source.signedInUser(run.context)
      signedIn = id === undefined ? undefined : normalCrmUserId(id)
    } catch (error) {
      if (run.signal?.aborted || error instanceof BudgetSpent) throw error
      gap(refusal("users", "no CRM user is linked to you this run", error, source.provider))
    }
  }
  if (signedIn !== undefined)
    await run.store.people.linkToOwnerByRule({
      provider: run.account.provider,
      id: crmIdentityId(run.account, signedIn, "user"),
    })
  return null
}

const ACTIVITIES = "crm:activities"
/** A first read goes this far back: older calls and e-mails rarely matter, and a busy portal holds years of them. */
const ACTIVITY_DAYS = 90

interface ActivityCursor {
  since: number
  page?: string
  newest: number
}

const activityCursor = (value: string | undefined): ActivityCursor | undefined => {
  try {
    const parsed = value === undefined ? undefined : (JSON.parse(value) as ActivityCursor)
    return typeof parsed?.since === "number" ? parsed : undefined
  } catch {
    return undefined
  }
}

/** As the id pass of a kind does, a list that would mark most of the stored activities deleted is held. */
const removeUnlistedActivities = async (run: Run, options: CrmSyncOptions, seen: string[]) => {
  const { store, account, source } = run
  const { stored, unlisted } = await store.crm.removeUnlistedActivities(account, seen, { dryRun: true })
  if (unlisted === 0) return
  if (!options.rescan && (seen.length === 0 || (stored >= GUARDED_FROM && unlisted > stored * MOST_UNLISTED))) {
    run.report.issues.push({
      kind: "deal",
      reason: "crm.activities-unlisted-held",
      message:
        `${source.provider} listed ${seen.length} activities, so ${unlisted} of the ${stored} stored would be marked ` +
        "deleted; nothing was — check the sign-in's rights, then run sync --rescan to let it through",
    })
    return
  }
  const done = await store.crm.removeUnlistedActivities(account, seen)
  if (run.report.activities) run.report.activities.removed += done.unlisted
}

/**
 * Activities and tasks changed since the last read, after every deal and lead of the run is stored: each is kept only
 * on the deals and leads this copy holds. Pages go on from where a stopped run left them.
 */
const readActivities = async (run: Run, options: CrmSyncOptions): Promise<BudgetStop | null> => {
  const { source, store, account } = run
  if (!source.activities || !(await store.crm.activitiesOn(account))) return null
  const read = { saved: 0, outOfScope: 0, removed: 0, state: "partial" as "partial" | "complete" }
  run.report.activities = read
  const saved = activityCursor((await store.sync.syncState(account, ACTIVITIES))?.value)
  const cursor: ActivityCursor = saved ?? { since: run.now - ACTIVITY_DAYS * DAY, newest: 0 }
  // Only a round read whole in this run, with no list refused, may show what was deleted: a resumed one lost its start.
  const seen = cursor.page === undefined ? new Set<string>() : undefined
  const gaps = run.gaps.length
  for (;;) {
    const why = run.budget.take()
    if (why) return why
    let page: CrmPage<CrmActivity>
    try {
      page = await source.activities.call(source, cursor.since, cursor.page, run.context)
    } catch (error) {
      if (run.signal?.aborted || error instanceof BudgetSpent) throw error
      if (!scopeOf(error)) throw error
      run.gaps.push(refusal("activities", "no activity or task was read", error, source.provider))
      return null
    }
    const done = await store.crm.saveActivities(account, page.items)
    read.saved += done.saved
    syncSaved(done.saved)
    read.outOfScope += done.outOfScope
    if (page.removed?.length) read.removed += await store.crm.removeActivities(account, page.removed)
    for (const one of page.items) seen?.add(one.externalId)
    cursor.newest = Math.max(cursor.newest, ...page.items.map((one) => one.updatedAt))
    run.moved()
    if (page.hasMore && page.nextCursor !== undefined) {
      cursor.page = page.nextCursor
      await store.sync.setSyncState(account, ACTIVITIES, JSON.stringify(cursor))
      if (run.signal?.aborted) return "cancelled"
      continue
    }
    if (page.listedAll && seen && run.gaps.length === gaps) await removeUnlistedActivities(run, options, [...seen])
    const next = page.cursor != null ? Number(page.cursor) : cursor.newest || cursor.since
    await store.sync.setSyncState(account, ACTIVITIES, JSON.stringify({ since: next, newest: 0 }))
    read.state = "complete"
    return null
  }
}

const STAGE_HISTORY = "crm:stage-history:"
/** As far back as activities: the funnel and the changes of the last quarter count exact moves. */
const HISTORY_DAYS = ACTIVITY_DAYS

/**
 * The CRM's own stage history of each kind, after the last entry read, on every sync: the funnel and the stage
 * tasks count it. A first read goes `HISTORY_DAYS` back.
 */
const readStageHistory = async (run: Run): Promise<BudgetStop | null> => {
  const { source, store, account } = run
  if (!source.stageHistory) return null
  const since = run.now - HISTORY_DAYS * DAY
  for (const kind of DEAL_KINDS.filter((one) => source.traits.kinds.includes(one))) {
    const key = `${STAGE_HISTORY}${kind}`
    let after = (await store.sync.syncState(account, key))?.value
    for (;;) {
      const why = run.budget.take()
      if (why) return why
      const page = await source.stageHistory.call(source, kind, since, after, run.context)
      await store.crm.saveStageEntries(account, page.items)
      run.moved()
      const next = page.hasMore ? page.nextCursor : (page.cursor ?? after)
      if (next !== undefined && next !== null) {
        after = next
        await store.sync.setSyncState(account, key, next)
      }
      if (!page.hasMore || page.nextCursor === undefined) break
      if (run.signal?.aborted) return "cancelled"
    }
  }
  await store.crm.expireStageEntries(account)
  return null
}

/** Runs a step whose source call may spend the budget mid-way: a spent budget is a stop, not a failure. */
const stopping = async (step: () => Promise<BudgetStop | null>): Promise<BudgetStop | null> => {
  try {
    return await step()
  } catch (error) {
    if (error instanceof BudgetSpent) return error.why
    throw error
  }
}

const readFields = async (run: Run, kind: CrmKind): Promise<BudgetStop | null> => {
  const why = run.budget.take()
  if (why) return why
  const fields = await (run.source.fields as NonNullable<CrmSource["fields"]>).call(run.source, kind, run.context)
  const { skipped } = await run.store.crm.saveFields(run.account, kind, fields)
  for (const one of skipped) run.report.issues.push({ kind, ...one })
  return null
}

/** One page saved; an item whose stage is unknown gets one more chance after the kind's pipelines are read again. */
const savePage = async (
  run: Run,
  kind: CrmKind,
  page: CrmPage<unknown>,
): Promise<{ saved: number; stop: BudgetStop | null }> => {
  const { store, account } = run
  if (!isItemKind(kind)) {
    const saved =
      kind === "person"
        ? await store.crm.savePeople(account, page.items as Parameters<typeof store.crm.savePeople>[1])
        : await store.crm.saveOrganizations(account, page.items as Parameters<typeof store.crm.saveOrganizations>[1])
    noted(run, kind, saved)
    return { saved: saved.saved, stop: null }
  }
  const items = page.items as CrmItem[]
  const users = { users: run.source.users !== undefined }
  const first = await store.crm.saveItems(account, kind, items, users)
  noted(run, kind, first)
  let { saved, skipped } = first
  let stop: BudgetStop | null = null
  if (skipped.some(({ reason }) => reason === "crm.stage-unknown") && !run.pipelinesReread.has(kind)) {
    run.pipelinesReread.add(kind)
    stop = await readPipelines(run, kind)
    if (!stop) {
      const again = new Set(
        skipped.filter(({ reason }) => reason === "crm.stage-unknown").map(({ externalId }) => externalId),
      )
      const retried = await store.crm.saveItems(
        account,
        kind,
        items.filter(({ externalId }) => again.has(externalId)),
        users,
      )
      noted(run, kind, retried)
      saved += retried.saved
      skipped = [...skipped.filter(({ reason }) => reason !== "crm.stage-unknown"), ...retried.skipped]
    }
  }
  // An item not kept is named, and the round goes on: one bad row must not stop the CRM's copy for good.
  for (const one of skipped) run.report.issues.push({ kind, ...one })
  return { saved, stop }
}

/** A chosen `unassigned` list replaces the sign-in's own user, which stays only when named (as b24's `chosenOf`). */
const scopeIds = (scope: CrmScope): string[] | null =>
  scope.mode === "all" ? null : [...new Set(scope.also.length ? scope.also : [scope.self])].sort()
const scopeKey = (scope: CrmScope): string => {
  const ids = scopeIds(scope)
  return ids ? `mine:${ids.join(",")}` : "all"
}
const idsOfKey = (key: string): string[] | null => (key.startsWith("mine:") ? key.slice(5).split(",") : null)

/** The scope new pages are read under; `null` before the first sync. A held narrowing is `held`, not this. */
const appliedScope = (cursor: CrmCursor | null) => {
  if (cursor === null) return null
  const users = idsOfKey(cursor.scope ?? "all")
  return users === null ? { mode: "all" as const } : { mode: "mine" as const, users }
}

/** Under `mine`, a row with no assignee is nobody's, so it is in scope. */
const inScope = (ids: readonly string[] | null, item: CrmItem) =>
  ids === null || item.assignee == null || ids.includes(item.assignee)

const normalAssignee = (item: CrmItem): CrmItem =>
  item.assignee == null ? item : { ...item, assignee: normalCrmUserId(item.assignee) }

const syncKind = async (run: Run, kind: CrmKind, options: CrmSyncOptions, result: CrmSyncResult) => {
  const { source, store, account, now, budget, signal } = run
  const name = cursorName(kind)
  let cursor = parseCrmCursor((await store.sync.syncState(account, name))?.value) ?? fresh()
  if (options.rescan)
    cursor = { ...cursor, round: { from: null, page: null, reset: false }, done: 0, pass: null, passAt: 0 }
  const scope = scopeKey(run.scope)
  const ids = isItemKind(kind) ? scopeIds(run.scope) : null
  const listedUnder = cursor.scope ?? "all"
  const before = idsOfKey(listedUnder)
  const changed = isItemKind(kind) && listedUnder !== scope
  let held = false
  // Narrowing is done here, by each stored row's assignee, so no list from the CRM can empty the copy.
  if (
    isItemKind(kind) &&
    ids &&
    (cursor.narrowing === true || (changed && (before === null || before.some((id) => !ids.includes(id)))))
  ) {
    const leaving = await store.crm.removeOutOfScope(account, kind, ids, { dryRun: true })
    const stored = await store.crm.count(account, kind)
    // A default `mine` whose own user holds few of the copy's rows is more likely a wrong sign-in than the owner's
    // wish: the stored rows wait for the owner to set the scope. New pages are still read under `mine`.
    held = !run.scopeSet && leaving > stored * MOST_UNLISTED
    if (held) {
      result.held = true
      run.report.issues.push({
        kind,
        reason: "crm.narrowing-held",
        message:
          `scope mine keeps the ${kind}s of user ${ids.join(", ")}: ${leaving} of the ${stored} stored would be ` +
          `marked deleted; none was, and none will be until the owner sets ${crmSettingKey(account, "scope")} ` +
          "to mine or all",
      })
    } else result.outOfScope += await store.crm.removeOutOfScope(account, kind, ids)
  }
  if (changed || cursor.narrowing) {
    // The cursor takes the new scope even while held: pages are read under it, so a later wider scope lists in full.
    const widened = changed && before !== null && (ids === null || ids.some((id) => !before.includes(id)))
    const { narrowing: _done, ...rest } = cursor
    cursor = {
      ...rest,
      ...(widened ? { round: { from: null, page: null, reset: false }, done: 0 } : {}),
      scope,
      ...(held ? { narrowing: true as const } : {}),
    }
  }
  let round: PendingRound = cursor.round ?? { from: cursor.token, page: null, reset: false }
  if (cursor.round === null) cursor = { ...cursor, done: 0 }
  let listed = false
  const show = () => Object.assign(result, { round: round.from === null ? "full" : "changes", reset: round.reset })
  show()
  const save = async (patch: Partial<CrmCursor> = {}) => {
    cursor = { ...cursor, round: listed ? null : round, updatedAt: now, ...patch }
    await store.sync.setSyncState(account, name, JSON.stringify(cursor))
  }
  let restarted = false
  const pages = new Set<string>()
  for (;;) {
    const why = budget.take()
    if (why) return why
    const page = await source.changes(kind, round.from, round.page ?? undefined, run.context)
    if (signal?.aborted) return "cancelled" as const
    if ("reset" in page) {
      if (round.page !== null && !restarted) {
        restarted = true
        round = { ...round, page: null }
      } else if (round.from === null)
        throw new CliError("invalid_response", `${source.provider} refused a full list as a dead cursor`)
      else round = { from: null, page: null, reset: true }
      cursor = { ...cursor, done: 0 }
      show()
      await save()
      continue
    }
    const items = isItemKind(kind) ? (page.items as CrmItem[]).map(normalAssignee) : page.items
    const kept = isItemKind(kind) ? (items as CrmItem[]).filter((item) => inScope(ids, item)) : items
    const { saved, stop } = await savePage(run, kind, { ...page, items: kept })
    result.saved += saved
    syncSaved(saved)
    if (page.removed?.length) result.removed += await store.crm.remove(account, kind, page.removed)
    if (kept.length < items.length && !held) {
      const left = (items as CrmItem[]).filter((item) => !inScope(ids, item)).map(({ externalId }) => externalId)
      result.outOfScope += await store.crm.remove(account, kind, left)
    }
    run.moved()
    // The page's skipped rows wait for the pipelines the budget refused: the next run reads the same page again.
    if (stop) {
      await save()
      return stop
    }
    cursor = { ...cursor, done: cursor.done + saved }
    if (!page.hasMore) {
      listed = true
      await save({ token: page.cursor ?? null })
      break
    }
    if (page.nextCursor === undefined)
      throw new CliError("invalid_response", `${source.provider} said there are more pages but gave no cursor`)
    if (pages.has(page.nextCursor))
      throw new CliError("invalid_response", `${source.provider} returned the same page twice`)
    pages.add(page.nextCursor)
    round = { ...round, page: page.nextCursor }
    await save()
  }
  const passes = source.ids && !source.traits.removedInChanges && kind !== "person"
  const due = cursor.pass !== null || now - cursor.passAt >= (options.passEvery ?? DAY)
  // A held narrowing keeps the stored rows outside the scope, and a source's list under mine names none of them.
  const listedOf = held && ids ? { users: ids } : {}
  if (passes && due) {
    const ids = source.ids as NonNullable<CrmSource["ids"]>
    let pass = cursor.pass ?? { page: null, startedAt: now, seen: [] }
    for (;;) {
      const why = budget.take()
      if (why) {
        result.pass = "partial"
        await save({ pass })
        return why
      }
      const page = await ids.call(source, kind, pass.page ?? undefined, run.context)
      if (signal?.aborted) return "cancelled" as const
      if (page.hasMore && page.nextCursor === undefined)
        throw new CliError("invalid_response", `${source.provider} said there are more ids but gave no cursor`)
      pass = { ...pass, seen: [...pass.seen, ...page.items], page: page.hasMore ? (page.nextCursor ?? null) : null }
      if (run.gaps.some((gap) => gap.kind === kind)) pass = { ...pass, unread: true }
      run.moved()
      if (!page.hasMore) break
      await save({ pass })
    }
    const before = pass.startedAt - CLOCK_MARGIN
    const stored = await store.crm.count(account, kind)
    const unlisted = await store.crm.removeUnlisted(account, kind, pass.seen, before, { ...listedOf, dryRun: true })
    const emptied = pass.seen.length === 0 && unlisted > 0
    const many = emptied || (stored >= GUARDED_FROM && unlisted > stored * MOST_UNLISTED)
    // What the sign-in could not read is not gone: no flag lets that through.
    const unread = pass.unread === true || run.gaps.some((gap) => gap.kind === kind)
    if (unlisted > 0 && (unread || (many && unlisted > (options.allowDeletions ?? 0)))) {
      result.pass = "held"
      run.report.issues.push({
        kind,
        reason: "crm.unlisted-held",
        message: unread
          ? `${source.provider} could not read all ${kind}s, so the ${unlisted} it did not list stay; nothing was ` +
            "marked deleted — check the sign-in's rights, then run sync again"
          : `${source.provider} listed ${pass.seen.length} ${kind} ids, so ${unlisted} of the ${stored} stored would ` +
            "be marked deleted; nothing was — check the sign-in's rights, then run sync --allow-deletions " +
            `${unlisted} to let them through`,
      })
    } else {
      result.unlisted = await store.crm.removeUnlisted(account, kind, pass.seen, before, listedOf)
      result.pass = "complete"
    }
    await save({ pass: null, passAt: pass.startedAt })
  }
  result.state = "complete"
  return null
}

/**
 * Brings one CRM account's copy up to date: both kinds' pipelines and each kind's fields, then companies, contacts,
 * the account's users and departments, deals and leads, each from its cursor or listed in full, a page at a time,
 * each page saved with the round's place in the cursor, so a run the budget stops, or one that fails, goes on from
 * there. Relationships held back for an end not stored yet are written at the end of the run. Deletions come from `changes()`, or
 * from a list of every id that marks only after its last page arrived, never what the adapter said it could not read,
 * and never more than half of a kind without `--allow-deletions`.
 */
export const syncCrm = async (
  source: CrmSource,
  store: MessageStore,
  account: AccountKey,
  options: CrmSyncOptions = {},
): Promise<CrmSyncReport> => {
  syncSaved(0)
  const now = options.now ?? Date.now()
  const budget = options.budget ?? runBudget()
  const setting = await store.crm.scope(account)
  const self = source.self ? normalCrmUserId(await source.self()) : undefined
  if (self !== undefined && !isCrmUserId(self))
    throw new CliError("invalid_response", `${source.provider} named its sign-in's user as "${self}", not a user id`)
  await recordCrmViewer(source, store, account, self)
  if (self !== undefined) {
    const owner = await store.crm.ownUser(account)
    if (owner === undefined) await store.crm.saveOwnUser(account, self)
    else if (owner !== self) {
      const setting = crmSettingKey(account, "self")
      throw new CliError(
        "validation_error",
        `this account's copy is user ${owner}'s, and this sign-in is user ${self}: one copy holds one user's ` +
          `deals, under scope all too, since ${setting} decides whose deals a later scope mine keeps; ` +
          `"config unset ${setting}" gives the copy to this sign-in`,
        { setting },
      )
    }
  }
  const listed = setting.mode === "mine" ? setting.also.map(normalCrmUserId) : []
  const allowed =
    self !== undefined && source.unassigned && listed.length && listed.every(isCrmUserId)
      ? await source.unassigned(listed)
      : { kept: listed }
  const dropped = listed.filter((id) => !allowed.kept.includes(id))
  const scope: CrmScope =
    self !== undefined && setting.mode === "mine"
      ? { mode: "mine", self, also: listed.filter((id) => !dropped.includes(id)) }
      : { mode: "all" }
  const report: CrmSyncReport = {
    provider: source.provider,
    account: account.account,
    scope,
    pipelines: 0,
    skippedOwnerRejected: 0,
    synced: [],
    issues: [],
    complete: true,
    state: "complete",
    progress: { requests: 0, saved: 0, steps: 0 },
  }
  if (dropped.length)
    report.issues.push({
      kind: "deal",
      reason: "crm.unassigned-dropped",
      message:
        `${crmSettingKey(account, "unassigned")} names user ${dropped.join(", ")}, not chosen: ` +
        `${allowed.message ?? `${source.provider} refused them`}; their deals and leads are not copied`,
    })
  let steps = 0
  const run: Run = {
    source,
    scope,
    scopeSet: setting.mode === "mine" && setting.explicit,
    store,
    account,
    now,
    budget,
    signal: options.signal,
    report,
    pipelinesReread: new Set(),
    moved: () => {
      steps += 1
    },
    gaps: CRM_KINDS.filter((kind) => !source.traits.kinds.includes(kind)).map((kind) => ({
      kind,
      reason: "not-listed" as const,
      message: `${source.provider} has no ${kind}s`,
    })),
    context: {
      spend: () => {
        const why = budget.take()
        if (why) throw new BudgetSpent(why)
      },
      gap: ({ kind, message, scope }) =>
        run.gaps.push({ kind, reason: "partial", message, ...(scope ? { scope } : {}) }),
      scope,
    },
    unlistedUsers: 0,
    droppedPending: 0,
    self,
  }
  const kinds = CRM_KINDS.filter((kind) => source.traits.kinds.includes(kind))
  const cursors = await Promise.all(kinds.map((kind) => store.sync.syncState(account, cursorName(kind))))
  const first = cursors.every((cursor) => cursor === undefined)
  const malformed =
    scope.mode === "mine" && setting.mode === "mine" ? setting.also.find((id) => !isCrmUserId(id)) : undefined
  let stopped: BudgetStop | null = null
  for (const kind of DEAL_KINDS)
    if (!stopped && kinds.includes(kind)) {
      stopped = await stopping(() => readPipelines(run, kind))
      if (options.signal?.aborted) stopped = "cancelled"
    }
  if (run.source.fields)
    for (const kind of kinds)
      if (!stopped) {
        stopped = await stopping(() => readFields(run, kind))
        if (options.signal?.aborted) stopped = "cancelled"
      }
  let usersRead = false
  for (const kind of kinds) {
    if (!usersRead && isItemKind(kind)) {
      usersRead = true
      if (!stopped) stopped = await stopping(() => readUsers(run))
    }
    const result: CrmSyncResult = {
      kind,
      round: "changes",
      reset: false,
      state: "partial",
      saved: 0,
      removed: 0,
      unlisted: 0,
      outOfScope: 0,
    }
    report.synced.push(result)
    if (stopped) continue
    if (malformed !== undefined && isItemKind(kind)) {
      Object.assign(result, {
        error: `unassigned holds "${malformed}", not a numeric user id: no ${kind} was read`,
        setting: crmSettingKey(account, "unassigned"),
      })
      continue
    }
    try {
      stopped = await syncKind(run, kind, options, result)
      // After every company of the run is stored, so one listed before the own company still gets its meaning.
      if (kind === "organization") noted(run, kind, await store.crm.saveCompanyTypes(account))
    } catch (error) {
      if (options.signal?.aborted) {
        stopped = "cancelled"
        continue
      }
      if (error instanceof BudgetSpent) {
        stopped = error.why
        continue
      }
      if (scopeOf(error)) run.gaps.push(refusal(kind, `no ${kind} was read`, error, source.provider))
      // An adapter's own failure says what went wrong; anything else may carry a request URL with a secret in it.
      result.error = isCliFailure(error) ? error.message : `the ${kind} copy could not be synced`
    }
  }
  // A relationship held back for an end a later page or kind brought is written now; it costs no request.
  run.droppedPending += (await store.crm.retryPending(account)).dropped
  // Activities and the stage history name no contact: their stop leaves the rows whole, and their catch-up may take
  // several runs.
  const rowsStopped = stopped
  if (!stopped && kinds.some(isItemKind)) {
    try {
      stopped = await stopping(() => readActivities(run, options))
    } catch (error) {
      if (options.signal?.aborted) stopped = "cancelled"
      else
        report.issues.push({
          kind: "deal",
          reason: "crm.activities-failed",
          message: isCliFailure(error) ? error.message : "the activities could not be read",
        })
    }
  }
  if (!stopped && kinds.some(isItemKind)) {
    try {
      stopped = await stopping(() => readStageHistory(run))
    } catch (error) {
      if (options.signal?.aborted) stopped = "cancelled"
      else
        report.issues.push({
          kind: "deal",
          reason: "crm.stage-history-failed",
          message: isCliFailure(error) ? error.message : "the stage history could not be read",
        })
    }
  }
  const narrowed = report.synced.some((one) => one.outOfScope > 0)
  const whole = report.synced.every(
    (one) => one.state === "complete" && one.error === undefined && !one.held && one.pass !== "held",
  )
  // Contacts have no scope of their own and no deletion check: they leave with the last deal or lead naming them.
  if (scope.mode === "mine" && (options.rescan || narrowed) && whole && !rowsStopped && kinds.includes("person"))
    report.contactsRemoved = await store.crm.removeContacts(account, { users: scopeIds(scope) ?? [], before: now })
  if (run.unlistedUsers)
    report.issues.push({
      kind: "deal",
      reason: "crm.not-reported",
      message: `${run.unlistedUsers} deal owner(s) are ${source.provider} users this CRM does not list; no owner was stored for them`,
    })
  if (run.droppedPending)
    report.issues.push({
      kind: "deal",
      reason: "crm.pending-dropped",
      message: `${run.droppedPending} relationship(s) waited too long for a contact, user or company that never came and were dropped`,
    })
  if (kinds.includes("organization") || kinds.includes("person")) {
    const matched = await store.knowledge.matchOrganizations()
    if (matched.merged.length || matched.proposed.length)
      report.organizations = { merged: matched.merged.length, proposed: matched.proposed.length }
  }
  await store.sync.setSyncState(account, GAPS, JSON.stringify(run.gaps))
  report.progress = {
    requests: budget.used,
    saved: report.synced.reduce((sum, one) => sum + one.saved, 0),
    steps,
  }
  report.complete = report.synced.every((one) => one.state === "complete" && one.error === undefined)
  report.state = report.complete && stopped === null ? "complete" : "partial"
  if (stopped) report.stopped = stopped
  if (report.state === "partial") {
    report.complete = false
    report.hint = CONTINUE
  }
  const groupHint = first ? await ungroupedHint(store, account) : undefined
  if (groupHint) report.groupHint = groupHint
  return report
}

/** The sync state the last failed `sync` leaves, `{ at, kinds }`; a sync with no failed kind clears it. */
export const SYNC_FAILED = "crm:sync-failed"
/**
 * The sync state holding when the last complete `sync` started: everything the CRM changed before it is in the copy,
 * so the digest's window ends there.
 */
export const SYNCED_FROM = "crm:synced-from"

/** `syncCrm`, leaving how it ended for the digest's health: the kinds that failed, or none. */
export const syncRecorded = async (...args: Parameters<typeof syncCrm>): ReturnType<typeof syncCrm> => {
  const [, store, account, options] = args
  const at = options?.now ?? Date.now()
  const record = (kinds: readonly string[]) =>
    store.sync
      .setSyncState(account, SYNC_FAILED, kinds.length ? JSON.stringify({ at, kinds }) : "")
      .catch(() => undefined)
  try {
    const report = await syncCrm(...args)
    const failed = report.synced.filter((one) => one.error !== undefined).map((one) => one.kind)
    await record(failed)
    if (report.state === "complete" && !failed.length) await store.sync.setSyncState(account, SYNCED_FROM, String(at))
    return report
  } catch (error) {
    await record(["all"])
    throw error
  }
}

/** Each kind's sync in the WC-LIFE-14 shape: `cursor_age_ms` growing on a `partial` one means nothing moves it. */
export const crmStatus = async (
  store: MessageStore,
  account: AccountKey,
  { profile, now, kinds = CRM_KINDS }: { profile: string; now: number; kinds?: readonly CrmKind[] },
) => {
  const saved = await store.crm.scope(account)
  const setting = { setting: saved.mode, explicit: saved.mode === "all" || saved.explicit }
  const items = []
  for (const kind of kinds) {
    const cursor = parseCrmCursor((await store.sync.syncState(account, cursorName(kind)))?.value)
    const progress = progressOf({
      job: `crm ${kind}`,
      profile,
      done: cursor?.done ?? 0,
      complete: cursor !== null && cursor.round === null && cursor.pass === null,
      ...(cursor?.updatedAt == null ? {} : { updatedAt: new Date(cursor.updatedAt).toISOString() }),
      now: new Date(now),
    })
    items.push({
      kind,
      round: cursor?.round ? (cursor.round.from === null ? "full" : "changes") : null,
      id_pass: cursor?.pass ? "partial" : cursor?.passAt ? new Date(cursor.passAt).toISOString() : null,
      stored: await store.crm.count(account, kind),
      ...(isItemKind(kind)
        ? { scope: { ...setting, applied: appliedScope(cursor), ...(cursor?.narrowing ? { held: true } : {}) } }
        : {}),
      ...progress,
      line: progressLine(progress),
    })
  }
  return { items, page: 1, limit: Math.max(1, items.length), hasMore: false }
}
