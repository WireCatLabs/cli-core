import { CliError } from "@wirecat/cli-base"
import type { BudgetStop, RunBudget } from "../background/budget.js"
import { syncSaved } from "../runs/sync-progress.js"
import type { MessageStore } from "../store/store.js"
import type { AccountKey } from "../store/types.js"
import type { TrackerChanges, TrackerIdPage } from "../tracker/source.js"

/** An id pass that would mark more than this share of a kind deleted is held: a tracker that lost rights lists none. */
const MOST_UNLISTED = 0.5
const GUARDED_FROM = 10

/**
 * `drop`: `--rescan` itself, which drops what is in progress; `full`: a rescan, asked now or by the run it goes on;
 * `allowed`: `--allow-deletions <count>`, how many an id pass the guard holds may still mark deleted.
 */
export interface Mode {
  drop: boolean
  full: boolean
  allowed: number
}

/** Where a round stands between runs: the cursor of its last finished round, and the round in progress. */
export interface RoundCursor {
  v: 1
  /** The cursor after the last finished round; `null` before the first. */
  token: string | null
  /** A round that stopped before its last page: the next run goes on from `page` with the same `from`. */
  round: { from: string | null; page: string | null } | null
  /** When the last complete id pass started; 0 before the first. */
  passAt: number
}

/**
 * An id pass in progress: the page to go on from and how many pages of ids it saved, each under its own name
 * (`<pass>:<n>`), so a page writes its own ids and never the whole list again. `ids` is a pass an older build began.
 */
interface RoundPass {
  v: 1
  started: number
  page: string | null
  pages?: number
  ids?: string[]
  /** The sign-in said, during this pass, that it could not read everything the pass lists. */
  unread?: true
  /** Every page is listed and kept; what is left is the end of the pass. */
  listed?: true
}

export const freshCursor = (): RoundCursor => ({ v: 1, token: null, round: null, passAt: 0 })

export const parsed = <T extends { v: number }>(value: string | null | undefined): T | null => {
  try {
    const found = JSON.parse(value ?? "null") as T | null
    return found?.v === 1 ? found : null
  } catch {
    return null
  }
}

export const passName = (cursor: string): string => `${cursor}:pass`

/** Thrown by a call context's `spend` when the budget is spent; the engine turns it into a `partial` stop. */
export class BudgetSpent extends Error {
  constructor(readonly why: BudgetStop) {
    super(`the run's budget is spent: ${why}`)
  }
}

export const stopping = async (step: () => Promise<BudgetStop | null>): Promise<BudgetStop | null> => {
  try {
    return await step()
  } catch (error) {
    if (error instanceof BudgetSpent) return error.why
    throw error
  }
}

export interface RoundRun {
  provider: string
  store: MessageStore
  account: AccountKey
  now: number
  budget: RunBudget
  signal?: AbortSignal
  progress: { requests: number; saved: number; steps: number }
}

export interface RoundResult {
  round: "full" | "changes"
  reset: boolean
  saved: number
  /** Rows the source gave that have no place in the copy, when there were any. */
  left_out?: number
  unlisted: number
  pass?: "complete" | "partial" | "held"
  held?: string
}

const cursorOf = async (run: RoundRun, name: string) =>
  parsed<RoundCursor>((await run.store.sync.syncState(run.account, name))?.value) ?? freshCursor()

/** Whether the round under `name` owes an id pass: one in progress, a rescan, or `every` since the last. */
export const passDue = async (run: RoundRun, name: string, mode: Mode, every: number): Promise<boolean> => {
  if (mode.full) return true
  if (parsed<RoundPass>((await run.store.sync.syncState(run.account, passName(name)))?.value)) return true
  return run.now - (await cursorOf(run, name)).passAt >= every
}

/** When the round under `name` last finished an id pass; 0 before the first. */
export const passedAt = async (run: RoundRun, name: string): Promise<number> => (await cursorOf(run, name)).passAt

/**
 * Reads one round's changes from where it stood, page by page, saving each page and the cursor after it in one
 * transaction: a page is saved with its cursor or not at all, and each commit waits for the disk. `label` names the
 * rows in errors: `issue` reads "issues".
 */
export const syncRound = async <T>(
  run: RoundRun,
  name: string,
  label: string,
  result: RoundResult,
  mode: Mode,
  read: (from: string | null, page: string | undefined) => Promise<TrackerChanges<T>>,
  save: (items: T[], state: Record<string, string> | undefined) => Promise<number>,
): Promise<BudgetStop | null> => {
  const { store, account, budget } = run
  let cursor = await cursorOf(run, name)
  let round = mode.drop
    ? { from: null, page: null }
    : (cursor.round ?? { from: mode.full ? null : cursor.token, page: null })
  const moved = (patch: Partial<RoundCursor>) => {
    cursor = { ...cursor, ...patch }
    return { [name]: JSON.stringify(cursor) }
  }
  const keep = (patch: Partial<RoundCursor>) => store.sync.setSyncState(account, name, moved(patch)[name] as string)
  const pages = new Set<string>()
  for (;;) {
    result.round = round.from === null ? "full" : "changes"
    const why = budget.take()
    if (why) {
      await keep({ round })
      return why
    }
    run.progress.requests += 1
    const page = await read(round.from, round.page ?? undefined)
    if (run.signal?.aborted) {
      await keep({ round })
      return "cancelled"
    }
    if ("reset" in page) {
      if (round.from === null)
        throw new CliError("invalid_response", `${run.provider} refused a full list of ${label}s`)
      result.reset = true
      round = { from: null, page: null }
      pages.clear()
      // A source may ask for the full list once only: an error on its first page must not lose the request.
      await keep({ round })
      continue
    }
    const broken = !page.hasMore
      ? undefined
      : page.nextCursor === undefined
        ? `${run.provider} said there are more ${label}s but gave no cursor`
        : pages.has(page.nextCursor)
          ? `${run.provider} gave the same page of ${label}s twice`
          : undefined
    // A cursor past a broken page would skip the rows the tracker failed to list.
    let state: Record<string, string> | undefined
    if (!broken) {
      if (page.hasMore) {
        pages.add(page.nextCursor as string)
        round = { ...round, page: page.nextCursor as string }
      }
      state = moved(page.hasMore ? { round } : { token: page.cursor ?? null, round: null })
    }
    if (page.items.length) {
      const changed = await save(page.items, state)
      result.saved += changed
      run.progress.saved += changed
      syncSaved(changed)
    } else if (state) await store.sync.setSyncState(account, name, state[name] as string)
    if (page.leftOut) result.left_out = (result.left_out ?? 0) + page.leftOut
    run.progress.steps += 1
    if (broken) throw new CliError("invalid_response", broken)
    if (!page.hasMore) return null
  }
}

export interface PassCalls {
  list(page: string | undefined): Promise<TrackerIdPage>
  /** Whether the sign-in has said, in this run, that it could not read everything the pass lists. */
  unread(): boolean
  /** Live stored rows the pass covers. */
  count(): Promise<number>
  /**
   * Marks deleted the live rows the list lacks that were not saved since `started`, with `state` in the same
   * transaction; a dry run counts them and writes nothing.
   */
  sweep(listed: string[], started: number, options: { dryRun?: true; state?: Record<string, string> }): Promise<number>
}

/**
 * Lists every id the round under `cursorName` covers and marks deleted each stored row the list lacks. A pass that
 * stops keeps the pages it read and goes on next run. It is held, and marks nothing, when the list is empty while rows
 * are stored, when it would mark more than half of ten or more rows deleted, or when the sign-in said it could not
 * read everything during the pass; `mode.allowed` lets a count through the first two, never the third.
 */
export const passRound = async (
  run: RoundRun,
  cursorName: string,
  label: string,
  result: RoundResult,
  mode: Mode,
  calls: PassCalls,
): Promise<BudgetStop | null> => {
  const { store, account, budget } = run
  const name = passName(cursorName)
  const pending = mode.drop ? null : parsed<RoundPass>((await store.sync.syncState(account, name))?.value)
  let pass: RoundPass = pending ?? { v: 1, started: run.now, page: null, pages: 0 }
  const pageName = (n: number) => `${name}:${n}`
  for (;;) {
    if (!pass.listed) {
      const why = budget.take()
      if (why) {
        await store.sync.setSyncState(account, name, JSON.stringify(pass))
        result.pass = "partial"
        return why
      }
      run.progress.requests += 1
      const page = await calls.list(pass.page ?? undefined)
      if (run.signal?.aborted) {
        await store.sync.setSyncState(account, name, JSON.stringify(pass))
        result.pass = "partial"
        return "cancelled"
      }
      if (calls.unread()) pass = { ...pass, unread: true }
      const n = pass.pages ?? 0
      // A pass that ended early would mark every unread row deleted.
      if (page.hasMore && (page.nextCursor === undefined || page.nextCursor === pass.page))
        throw new CliError("invalid_response", `${run.provider} gave no new page of ${label} ids`)
      // The last page is kept too, so a pass whose end stops (a source confirming rows one by one) lists nothing again.
      pass = page.hasMore
        ? { ...pass, page: page.nextCursor as string, pages: n + 1 }
        : { ...pass, pages: n + 1, listed: true }
      await store.sync.applyDelta(account, {
        state: { [pageName(n)]: JSON.stringify(page.items), [name]: JSON.stringify(pass) },
      })
      if (page.hasMore) continue
    }
    const n = pass.pages ?? 0
    const listed = [...(pass.ids ?? [])]
    const done: Record<string, string> = {}
    for (let at = 0; at < n; at++) {
      const kept = (await store.sync.syncState(account, pageName(at)))?.value
      for (const id of (JSON.parse(kept ?? "[]") as string[] | null) ?? []) listed.push(id)
      done[pageName(at)] = "null"
    }
    const cursor = await cursorOf(run, cursorName)
    // Apart, a crash between them would run a pass again whose marks are saved, or drop one without its `passAt`.
    const state = { ...done, [name]: "null", [cursorName]: JSON.stringify({ ...cursor, passAt: pass.started }) }
    const stored = await calls.count()
    const unlisted = await calls.sweep(listed, pass.started, { dryRun: true })
    const unread = pass.unread === true || calls.unread()
    const emptied = listed.length === 0 && unlisted > 0
    const many = emptied || (stored >= GUARDED_FROM && unlisted > stored * MOST_UNLISTED)
    // What the sign-in could not read is not gone: no flag marks it deleted.
    if (unlisted > 0 && (unread || (many && unlisted > mode.allowed))) {
      result.pass = "held"
      result.held = unread
        ? `${run.provider} could not read all ${label}s, so the ${unlisted} it did not list stay; nothing was ` +
          "marked deleted. Check the sign-in's rights, then run sync again"
        : `${run.provider} listed ${listed.length} ${label} ids, so ${unlisted} of the ${stored} stored would be ` +
          `marked deleted; nothing was. Check the sign-in's rights, then run sync --allow-deletions ${unlisted} to ` +
          "let them through"
      await store.sync.applyDelta(account, { state })
    } else {
      result.unlisted += await calls.sweep(listed, pass.started, { state })
      result.pass = "complete"
    }
    return null
  }
}
