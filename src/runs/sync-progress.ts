import { AsyncLocalStorage } from "node:async_hooks"
import { stepLines } from "../terminal/step-lines.js"
import type { EventSink } from "./events.js"
import { viaOf } from "./run-context.js"
import { runEvent } from "./scope.js"

/** At most this often a progress line, so a run of fast pages or of chats already current does not flood the window. */
const PROGRESS_EVERY_MS = 500

export interface SyncCounts {
  chats: number | null
  chats_done: number | null
  fetched: number
  /** How many items the run expects to save; left out or null when the source does not say. */
  total?: number | null
}

/**
 * A sync's progress for a window to draw a bar by: counts only, because the lines reach a desktop app and its logs —
 * never a chat's id or title. `always` keeps the first and the last line through the throttle. The run's log gets the
 * same counts as `sync.progress`, whatever the output format.
 */
export const syncProgress = (emit: ReturnType<typeof stepLines>, log: () => EventSink = () => runEvent) => {
  let last = Number.NEGATIVE_INFINITY
  /** False when the throttle kept the line back. */
  return (counts: SyncCounts, always = false): boolean => {
    const now = Date.now()
    if (!always && now - last < PROGRESS_EVERY_MS) return false
    last = now
    emit({ event: "progress", step: "sync", ...counts })
    log()({
      event: "progress",
      operation: "sync.progress",
      kind: "progress",
      counts: Object.fromEntries(
        Object.entries(counts).filter((entry): entry is [string, number] => typeof entry[1] === "number"),
      ),
    })
    return true
  }
}

interface Tally {
  fetched: number
  total: number | null
  /** Set once a source could not say how much it has: a later count alone would not be the whole. */
  unknown: boolean
  /** Counted since the last call of `line`, which may have dropped it. */
  unsaid: boolean
  log?: EventSink
  line: ReturnType<typeof syncProgress>
  /** The plain-text line for a person or an agent reading text; none under `--json`, whose stderr stays machine lines. */
  text?: (line: string) => void
  /** What the caller of an engine says it is reading, in place of the bare count. */
  reading?: string
  startedAt: number
  saidAt: number
}

/**
 * A first sync of a large account runs for minutes; silent, it reads as hung (gthb#18). Text output says how far it
 * got, but only once a run is long, so a short sync and a CLI's own tests still see an empty stderr on success.
 */
const TEXT_AFTER_MS = 10_000
const TEXT_EVERY_MS = 10_000

const textLine = (tally: Tally) => {
  const now = Date.now()
  if (!tally.text || now - tally.startedAt < TEXT_AFTER_MS || now - tally.saidAt < TEXT_EVERY_MS) return
  tally.saidAt = now
  const of = tally.unknown || tally.total === null ? "" : ` of ${tally.total}`
  tally.text(tally.reading ? `sync: ${tally.reading}` : `sync: ${tally.fetched}${of} saved so far, still reading`)
}

const tallies = new AsyncLocalStorage<Tally>()

const asksJson = (words: readonly string[]): boolean =>
  words.some((word) => word === "--json" || word.startsWith("--json=") || word === "--jsonl")

const report = (tally: Tally, always = false) =>
  tally.line(
    { chats: null, chats_done: null, fetched: tally.fetched, total: tally.unknown ? null : tally.total },
    always,
  )

/**
 * Runs a command with somewhere for its sync engines to report to. Only a `sync` prints: `mail send` and a reminder
 * sync on the way to their own answer. Only WireCat Desktop draws the bar, and a script or a CLI's own tests read
 * stderr as empty on success, so the lines go out only when Desktop ran the command; the run's log keeps them always.
 * In text a run longer than ten seconds also says, every ten seconds, how much it saved.
 */
export const withSyncProgress = async <T>(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  diagnostic: (line: string) => void,
  body: () => Promise<T>,
): Promise<T> => {
  const end = argv.indexOf("--")
  const words = argv.slice(0, end < 0 ? undefined : end)
  if (!words.includes("sync")) return tallies.exit(body)
  const tally: Tally = {
    fetched: 0,
    total: null,
    unknown: false,
    unsaid: false,
    line: syncProgress(stepLines(diagnostic, asksJson(words) && viaOf(env) === "desktop"), () => tally.log ?? runEvent),
    ...(asksJson(words) ? {} : { text: diagnostic }),
    startedAt: Date.now(),
    saidAt: Number.NEGATIVE_INFINITY,
  }
  const result = await tallies.run(tally, body)
  // A program that printed its own failure returns its exit code, and the failure stays the last line.
  if (tally.unsaid && (typeof result !== "number" || result === 0)) report(tally, true)
  return result
}

/** A command whose run is kept from hooks, not around its action, names the log its progress goes to. */
export const logSyncProgress = (log: EventSink): void => {
  const tally = tallies.getStore()
  if (tally) tally.log = log
}

const counted = (change: (tally: Tally) => void) => {
  const tally = tallies.getStore()
  if (!tally) return
  change(tally)
  tally.unsaid = !report(tally)
  textLine(tally)
}

/** Items a sync engine saved just now. */
export const syncSaved = (count: number): void =>
  counted((tally) => {
    tally.fetched += count
  })

/**
 * What a long sync reads now and how much is left, in the CLI's own words (gthb: "code octo-org/app: pull requests
 * 150/260, …"): the text line every ten seconds says it in place of the bare count; `undefined` goes back to the count.
 * Desktop's bar and the run's log keep the counts.
 */
export const syncReading = (line: string | undefined): void => {
  const tally = tallies.getStore()
  if (!tally) return
  tally.reading = line
  textLine(tally)
}

/** Said once and at once to a person reading text, such as why the run ahead is long; nothing under `--json`. */
export const syncNote = (line: string): void => {
  tallies.getStore()?.text?.(`sync: ${line}`)
}

/** Items a sync engine is about to save; null when its source does not say. */
export const syncExpects = (count: number | null): void =>
  counted((tally) => {
    if (count === null) tally.unknown = true
    else tally.total = (tally.total ?? 0) + count
  })
