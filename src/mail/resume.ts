import { createHash } from "node:crypto"
import type { MailRule } from "./rules.js"

/** Inclusive UID stretches, sorted and apart: a mailbox read newest first in batches stays a few stretches. */
export type Ranges = [number, number][]

/** Where a folder's listing stopped, kept in the store beside the mail it describes, so a restored backup agrees. */
export interface ResumePoint {
  validity: string
  done: Ranges
  /** The rules the done mail was decided under; other rules decide it again. */
  rules: string
  /**
   * The widest recent listing of every message, the only kind that proves deletions and refreshes labels and
   * flags: a later run whose window it covers may list only what is not done.
   */
  full: { since: string; at: string }
  /** The widest window searched: its messages, and how many of them are done; a narrower run leaves it. */
  window: { since: string; total: number; done: number }
  /**
   * The widest window ever listed, kept across a rule change, a new UIDVALIDITY or --rescan, which start `window`
   * over: a timer's 30 days must never stand in for a mailbox read since 2004.
   */
  widest?: { since: string; total: number; at: string }
  /**
   * From this date on, every stored email of the folder has its UID in `email_locations`: a listing that gives UIDs
   * and flags is enough to refresh flags and prove deletions. Absent after an engine that did not know locations
   * wrote the point, and then one header listing records them.
   */
  located?: string
  /** What the latest run listed, whatever its window. */
  last?: { since: string; total: number; done: number; at: string }
  updatedAt: string
}

/** A whole listing at least this often, so deletions, labels and read state are never more than a day old. */
export const FULL_PASS_MS = 86_400_000

export const resumeKey = (folder: string): string => `mail_resume:${folder}`

/** An mbox file has no UIDs: an unchanged file read to the end has nothing new. */
export const MBOX_RESUME = "mail_resume:mbox"

export interface FileStamp {
  size: number
  mtimeMs: number
}

export interface MboxPoint extends FileStamp {
  /** Every email of the file was read: a run cut short by --limit reads it again. */
  complete: boolean
  /** The start of the window read and the rules its mail was decided under; absent in an older engine's point. */
  since?: string
  rules?: string
  updatedAt: string
}

/** Whether the unchanged file has nothing new for this run: read to the end, from as early on, under the same rules. */
export const mboxPointCovers = (point: MboxPoint, stamp: FileStamp, since: Date, rules: string): boolean =>
  point.complete &&
  point.size === stamp.size &&
  point.mtimeMs === stamp.mtimeMs &&
  point.rules === rules &&
  point.since !== undefined &&
  Date.parse(point.since) <= since.getTime()

export const rangesOf = (values: Iterable<number>): Ranges => {
  const sorted = [...new Set(values)].sort((a, b) => a - b)
  const ranges: Ranges = []
  for (const value of sorted) {
    const last = ranges.at(-1)
    if (last !== undefined && value === last[1] + 1) last[1] = value
    else ranges.push([value, value])
  }
  return ranges
}

export const mergeRanges = (a: Ranges, b: Ranges): Ranges => {
  const merged: Ranges = []
  for (const [from, to] of [...a, ...b].sort(([x], [y]) => x - y)) {
    const last = merged.at(-1)
    if (last !== undefined && from <= last[1] + 1) last[1] = Math.max(last[1], to)
    else merged.push([from, to])
  }
  return merged
}

export const within = (ranges: Ranges, value: number): boolean => {
  let low = 0
  let high = ranges.length - 1
  while (low <= high) {
    const middle = (low + high) >> 1
    const [from, to] = ranges[middle] as [number, number]
    if (value < from) high = middle - 1
    else if (value > to) low = middle + 1
    else return true
  }
  return false
}

/**
 * Only what decides mail: the action, whether it is protected, and every match field (subject, to, preset, age… as
 * well as the sender). A changed reason or date is the same rule.
 */
export const rulesKey = (rules: readonly MailRule[]): string =>
  createHash("sha256")
    .update(
      JSON.stringify(
        rules
          .map(({ match, action, protected: guarded }) =>
            JSON.stringify([
              action,
              guarded === true,
              Object.entries(match)
                .filter(([, value]) => value !== undefined)
                .sort(([a], [b]) => a.localeCompare(b)),
            ]),
          )
          .sort(),
      ),
    )
    .digest("hex")
    .slice(0, 16)

export const parsePoint = <T>(value: string | undefined): T | undefined => {
  if (value === undefined) return undefined
  try {
    return JSON.parse(value) as T
  } catch {
    return undefined
  }
}
