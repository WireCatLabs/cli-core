import { CliError } from "@wirecat/cli-base"
import { timezoneOf } from "@wirecat/cli-base/query"
import { wallClock } from "../cli/local-times.js"
import { RECORDINGS } from "../errors/recordings-reasons.js"
import { formatMeetingReference } from "../meetings/index.js"
import type { StoredRecording } from "../store/sqlite/recording-outcomes.js"
import { type DEFAULT_LIMITS, MOST_LIMITS, raiseLimitCommand, ruleArgument } from "./rule.js"

export interface LimitNumbers {
  limit: keyof typeof DEFAULT_LIMITS
  used: number
  max: number
  /** When it starts again at zero; null for a limit of one run. */
  resets_at: string | null
}

/**
 * Why a rule stopped or a recording failed. Every field is required, so no failure can leave out what happened, to
 * which rule, why, what to run and what happens next.
 * @experimental
 */
export interface RecordingFailure {
  reason: string
  rule: string
  recording: string | null
  step: string | null
  message: string
  why: string
  fix: string
  next: string
  /** Where WireCat Desktop changes the same thing. */
  desktop: string
  limit?: LimitNumbers
}

export const recordingRef = (recording: StoredRecording) =>
  formatMeetingReference({ type: "meeting", accountId: recording.accountId, meetingId: recording.meetingId })

/** No title: other people wrote it, and an error's text is read as ours. */
export const recordingName = (recording: StoredRecording) =>
  `${recording.provider} ${recordingRef(recording)} of ${wallClock(timezoneOf()).time(
    new Date(recording.startedAt ?? recording.createdAt).toISOString(),
  )}`

/** One failure as a person reads it. */
export const failureText = (failure: RecordingFailure): string =>
  [
    `Rule ${ruleArgument(failure.rule)}${failure.recording ? `, ${failure.recording}` : ""}${
      failure.step ? `, step ${failure.step}` : ""
    }: ${failure.message}`,
    `Why: ${failure.why}`,
    `Fix: ${failure.fix}`,
    `Next: ${failure.next}`,
  ].join("\n")

const CODES = new Map(RECORDINGS.map(([reason, code]) => [reason, code]))

export const failureError = (failure: RecordingFailure): CliError => {
  const { message: _, ...details } = failure
  const code = CODES.get(failure.reason)
  return new CliError(code && code !== "internal_error" ? code : "invalid_response", failureText(failure), {
    ...details,
  })
}

const number = (value: number) => value.toLocaleString("en-US")

/** The next local midnight, when the day's tokens start again. */
export const nextMidnight = (now: number, zone = timezoneOf()): number => {
  const day = (at: number) => new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(at)
  // A day lasts 23 to 25 hours where clocks change, so the edge is searched for, not added.
  let before = now
  let after = now + 26 * 3_600_000
  while (after - before > 1) {
    const middle = Math.floor((before + after) / 2)
    if (day(middle) === day(now)) before = middle
    else after = middle
  }
  return after
}

/** The local midnight today began at. */
export const lastMidnight = (now: number, zone = timezoneOf()): number => {
  const previous = nextMidnight(now - 26 * 3_600_000, zone)
  const next = nextMidnight(previous, zone)
  return next <= now ? next : previous
}

const span = (ms: number) => {
  const minutes = Math.max(1, Math.round(ms / 60_000))
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`
}

/** A limit stopped the rule: the numbers, when it starts again, and the command that raises it. */
export const limitFailure = (given: {
  command: string
  rule: string
  limit: LimitNumbers["limit"]
  used: number
  max: number
  /** What the next step needs; it is what would go over. */
  needs?: number
  waiting: number
  now: number
}): RecordingFailure => {
  const { command, rule, limit, used, max, needs, waiting, now } = given
  const daily = limit === "tokens_per_day"
  const what = {
    tokens_per_day: "daily token limit reached",
    tokens_per_run: "token limit of one run reached",
    recordings_per_run: "recordings limit of one run reached",
  }[limit]
  const unit = limit === "recordings_per_run" ? "recordings" : "tokens"
  const reset = daily ? nextMidnight(now) : null
  return {
    reason: "recordings.limit-reached",
    rule,
    recording: null,
    step: null,
    message: `${what} (${number(used)} of ${number(max)} ${unit} used ${daily ? "today" : "in this run"})`,
    why: needs
      ? `the next step needs about ${number(needs)} tokens, which would go over ${number(max)}`
      : `one run takes at most ${number(max)} recordings`,
    fix: raiseLimitCommand(
      command,
      rule,
      limit,
      Math.min(MOST_LIMITS[limit], Math.max(max * 2, needs ? Math.ceil((used + needs) / 1000) * 1000 : 0)),
    ),
    next: `${waiting === 1 ? "1 recording waits and runs" : `${number(waiting)} recordings wait and run`} ${
      reset === null ? "in the next run" : `after the limit resets at 00:00 (in ${span(reset - now)})`
    }`,
    desktop: `Recordings → Rules → ${rule} → Limits`,
    limit: { limit, used, max, resets_at: reset === null ? null : new Date(reset).toISOString() },
  }
}
