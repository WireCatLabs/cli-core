import type { Range } from "../store/store.js"

export interface Estimate {
  /** Messages the store holds of the chat. */
  held: number
  ranges: Range[]
  /** Messages a full backfill would still fetch — `null` when nothing held gives a density to go on. */
  missing: number | null
  requests: number | null
  /** Runs at this `--max-pages` to finish. */
  runs: number | null
  seconds: number | null
}

/** A request's own round trip, on top of `--pause`: Telegram's history answers in a few hundred ms. */
export const REQUEST_MS = 400

/** A stored message as the estimate reads it: its id and when it was sent, in ms. */
export interface Point {
  id: number
  at: number
}

/** What the store knows of one chat, for pricing a run narrowed by `--since-time` or `--last`. */
export interface WindowFacts {
  ranges: Range[]
  /** The newest message stored, held stretch or not. */
  newest?: Point
  /** When the chat list last said its newest message was sent; later than `newest` means messages not stored yet. */
  lastMessageAt?: number
  /** Messages per millisecond over the newest stored ones: how fast the chat writes lately. */
  perMs?: number
  /** Stored messages sent at the floor or later. */
  heldSince: number
  /** The newest stored message sent before the floor. */
  beforeFloor?: Point
  /** Stored messages in the newest held stretch, when it reaches the newest stored message. */
  heldTop: number
}

/**
 * How a window's count was reached: `held` the store holds it all, `quiet` the chat list shows nothing sent since the
 * floor, `rate` the chat's recent pace times the time not held, `unpriced` nothing stored to go on.
 */
export type Basis = "held" | "quiet" | "rate" | "unpriced"

export interface WindowEstimate {
  held: number
  missing: number | null
  requests: number | null
  runs: number | null
  seconds: number | null
  basis: Basis
}

const costOf = (
  missing: number | null,
  steps: number,
  { page, maxPages, pauseMs }: { page: number; maxPages: number; pauseMs: number },
) => {
  if (missing === null) return { requests: null, runs: null, seconds: null }
  const requests = missing === 0 ? 0 : Math.ceil(missing / page) + steps
  return {
    requests,
    runs: Math.ceil(requests / maxPages),
    seconds: Math.round((requests * (pauseMs + REQUEST_MS)) / 1000),
  }
}

/**
 * **What a run narrowed to messages sent since `floor`, or to the newest `last`, would still fetch** — from the store
 * alone. Ids say nothing of time, so what is not held is priced at the chat's recent pace: an estimate, never a count.
 * Messages newer than the newest stored come from the chat list's last message time, as of when it was saved.
 */
export const estimateWindow = (
  facts: WindowFacts,
  { floor, last, ...pacing }: { floor?: number; last?: number; page: number; maxPages: number; pauseMs: number },
): WindowEstimate => {
  const { newest, lastMessageAt, perMs, ranges } = facts
  const held = floor === undefined ? facts.heldTop : facts.heldSince
  const top = newest && ranges.find((range) => range.from <= newest.id && newest.id <= range.to)
  const covered = top !== undefined && facts.beforeFloor !== undefined && top.from <= facts.beforeFloor.id
  // As `messages sync --all` skips a chat without asking: its last message is held, in a stretch reaching the floor.
  const current =
    floor !== undefined &&
    top !== undefined &&
    lastMessageAt !== undefined &&
    newest !== undefined &&
    newest.at >= lastMessageAt &&
    (newest.at < floor || covered)
  // A chat the run does not skip costs its newest page even when nothing in it is new.
  const checked = (missing: number | null, steps: number) => {
    const cost = costOf(missing, steps, pacing)
    return missing === 0 && !current ? costOf(1, 0, { ...pacing, page: 1 }) : cost
  }
  const quiet = floor !== undefined && lastMessageAt !== undefined && lastMessageAt < floor
  if (quiet) return { held, missing: 0, ...checked(0, 0), basis: "quiet" }
  if (!newest) return { held, missing: null, ...costOf(null, 0, pacing), basis: "unpriced" }
  const headFrom = Math.max(newest.at, floor ?? newest.at)
  const unheldHead = lastMessageAt !== undefined && lastMessageAt > headFrom
  const head = !unheldHead
    ? 0
    : perMs === undefined
      ? null
      : Math.max(1, Math.round(perMs * (lastMessageAt - headFrom)))
  if (floor === undefined) {
    const wanted = last ?? 0
    const missing = head === null ? null : Math.min(wanted, head + Math.max(0, wanted - head - facts.heldTop))
    return { held, missing, ...checked(missing, 1), basis: missing === 0 ? "held" : "rate" }
  }
  // Nothing stored since the floor and no list time: the chat may be quiet or not, and nothing tells its pace since.
  if (newest.at < floor && lastMessageAt === undefined)
    return { held, missing: null, ...costOf(null, 0, pacing), basis: "unpriced" }
  const body =
    newest.at < floor || covered
      ? 0
      : perMs === undefined
        ? null
        : Math.max(0, Math.round(perMs * (newest.at - floor)) + 1 - facts.heldSince)
  const missing = head === null || body === null ? null : head + body
  const steps = ranges.filter((range) => range.to >= (facts.beforeFloor?.id ?? 0)).length
  const basis: Basis = missing === null ? "unpriced" : missing === 0 ? "held" : "rate"
  return { held, missing, ...checked(missing, steps), basis }
}

/**
 * **What a full backfill would still cost, from the store alone** — no request. Message ids leave
 * gaps (deletions, and in private chats and small groups one counter across the whole account), so
 * the ids not held are priced at the density of the stretches that are: an estimate, never a count.
 */
export const estimateBackfill = ({
  ranges,
  held,
  newest,
  page,
  maxPages,
  pauseMs,
}: {
  ranges: Range[]
  held: number
  /** The newest message id the store holds of the chat, held stretch or not. */
  newest: number | undefined
  page: number
  maxPages: number
  pauseMs: number
}): Estimate => {
  const lowest = ranges[0]
  const top = ranges.at(-1)
  if (!lowest || !top) return { held, ranges, missing: null, requests: null, runs: null, seconds: null }

  const covered = ranges.reduce((sum, range) => sum + range.to - range.from + 1, 0)
  const between = ranges.slice(1).reduce((sum, range, index) => sum + range.from - (ranges[index]?.to ?? 0) - 1, 0)
  const gapIds = lowest.from - 1 + between + Math.max(0, (newest ?? top.to) - top.to)
  const inRanges = Math.min(held, covered)
  const missing = gapIds === 0 ? 0 : Math.round((inRanges / covered) * gapIds)
  // Each held stretch below the newest costs one request to step over.
  const requests = missing === 0 ? 0 : Math.ceil(missing / page) + ranges.length
  return {
    held,
    ranges,
    missing,
    requests,
    runs: Math.ceil(requests / maxPages),
    seconds: Math.round((requests * (pauseMs + REQUEST_MS)) / 1000),
  }
}
