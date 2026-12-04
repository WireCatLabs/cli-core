import * as v from "valibot"
import { count, reference, text, time, untrusted } from "./fields.js"

const amount = v.nullable(v.pipe(v.number(), v.minValue(0)))

/** What one rule did to one recording: an item of `recordings list`. */
export const recordingRun = v.strictObject({
  ref: reference,
  title: v.nullable(text),
  provider: text,
  started_at: v.nullable(time),
  rule: text,
  status: v.picklist(["done", "failed", "skipped", "pending", "waiting"]),
  steps: v.record(v.string(), text),
  tokens: count,
  cost_usd: amount,
  problem: v.nullable(text),
  updated_at: time,
  untrusted,
})

/** The answer of `recordings show`: every step and delivery of every rule, oldest first. */
export const recordingLog = v.strictObject({
  ref: reference,
  title: v.nullable(text),
  provider: text,
  started_at: v.nullable(time),
  rules: v.array(
    v.strictObject({
      rule: text,
      status: recordingRun.entries.status,
      log: v.array(
        v.strictObject({
          id: count,
          kind: v.picklist(["recording", "step", "delivery"]),
          what: text,
          attempt: count,
          status: text,
          output: v.unknown(),
          result: v.nullable(text),
          error: v.nullable(v.record(v.string(), v.unknown())),
          prompt_version: v.nullable(text),
          model: v.nullable(text),
          tokens: v.nullable(count),
          cost_usd: amount,
          at: time,
        }),
      ),
    }),
  ),
  untrusted,
})

/** The answer of `recordings start|stop|status`. */
export const recordingsStatus = v.strictObject({
  on: v.boolean(),
  every_minutes: count,
  last_run_at: v.nullable(time),
  last_exit_code: v.nullable(v.number()),
  rules: v.array(
    v.strictObject({
      rule: text,
      waiting: count,
      tokens_today: count,
      tokens_per_day: count,
      problem: v.nullable(text),
    }),
  ),
  agent: v.strictObject({
    schedule: text,
    on: v.boolean(),
    harness: v.nullable(text),
    steps_waiting: count,
    last_run_at: v.nullable(time),
    problem: v.nullable(text),
  }),
})

/** Why a rule's run, or one of its recordings, ended: what happened, why, and the command that fixes it. */
const recordingFailure = v.strictObject({
  reason: text,
  rule: text,
  recording: v.nullable(text),
  step: v.nullable(text),
  message: text,
  why: text,
  fix: text,
  next: text,
  desktop: text,
  limit: v.optional(v.strictObject({ limit: text, used: count, max: count, resets_at: v.nullable(time) })),
})

/** One rule's run: an item of `recordings rules run`. */
export const recordingRuleRun = v.strictObject({
  rule: text,
  done: v.array(reference),
  failed: v.array(reference),
  skipped: v.array(reference),
  waiting: v.array(reference),
  tokens: count,
  cost_usd: amount,
  stopped: v.nullable(recordingFailure),
  failures: v.array(recordingFailure),
})

/** One write to a place other than WireCat: an item of `recordings retry`, `confirm` and `reject`. */
export const recordingDelivery = v.strictObject({
  id: count,
  ref: reference,
  rule: text,
  to: text,
  attempt: count,
  status: v.picklist(["done", "failed", "outcome_unknown", "proposed", "rejected"]),
  result: v.nullable(text),
  /** The owner changed the proposed text before confirming it. */
  edited: v.boolean(),
  problem: v.nullable(text),
  fix: v.nullable(text),
})

export const recordingRule = v.strictObject({
  id: count,
  name: text,
  enabled: v.boolean(),
  sources: v.array(text),
  steps: v.array(text),
  deliver: v.array(text),
  limits: v.record(v.string(), v.unknown()),
  created_at: time,
  updated_at: time,
  updated_by: text,
})
