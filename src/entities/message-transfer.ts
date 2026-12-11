import * as v from "valibot"
import { actionableError, batchResult } from "./batch-result.js"
import { catchUpPreparation } from "./conversation-preparation.js"
import { extractionReport, extractionSummary } from "./extraction-report.js"
import { count, id, text } from "./fields.js"

export const savedMessageFile = v.strictObject({
  kind: text,
  path: text,
  bytes: count,
  existing: v.optional(v.literal(true)),
})
const files = v.array(savedMessageFile)
export const messageDownload = v.union([
  v.strictObject({
    files,
    extraction: v.optional(extractionReport),
    complete: v.optional(v.literal(false)),
    batch: v.optional(batchResult),
  }),
  v.strictObject({
    files,
    chat: v.nullable(id),
    saved: count,
    existing: count,
    complete: v.boolean(),
    batch: v.optional(batchResult),
    stopped: v.optional(v.literal(true)),
    extraction: v.optional(extractionSummary),
  }),
])

/** Opaque history keys: numeric message IDs, or time indexing selected by the provider. */
const historyRange = v.strictObject({ from: v.number(), to: v.number() })
export const messageSyncEstimate = v.strictObject({
  chat: id,
  held: count,
  ranges: v.array(historyRange),
  missing: v.nullable(count),
  requests: v.nullable(count),
  runs: v.nullable(count),
  seconds: v.nullable(count),
})
/**
 * `--dry-run` with `--since-time`, `--last` or `--all`: every number an estimate from the store, none asked. `basis`
 * says how a chat's count was reached; `unpriced` chats count at one request each.
 */
export const messageSyncWindowEstimate = v.strictObject({
  estimated: v.literal(true),
  chats: count,
  missing: count,
  requests: count,
  seconds: count,
  runs: count,
  list_requests: count,
  unpriced: count,
  quiet: count,
  held: count,
  items: v.array(
    v.strictObject({
      chat: id,
      title: v.nullable(text),
      held: count,
      missing: v.nullable(count),
      requests: v.nullable(count),
      runs: v.nullable(count),
      seconds: v.nullable(count),
      basis: v.picklist(["held", "quiet", "rate", "unpriced"]),
    }),
  ),
  limited: v.strictObject({ group_too_large: count, older_than_window: count, muted: count }),
  too_large: v.array(v.strictObject({ chat: id, title: v.nullable(text), members: count })),
})
const tasks = v.optional(
  v.strictObject({
    added: count,
    closed: count,
    review: count,
    held: v.optional(count),
    held_chats: v.optional(count),
  }),
)
const historyLimited = v.picklist(["group_too_large", "older_than_window"])
/**
 * What the sync did after the fetch so search finds the messages by meaning: conversations built, chunks and messages
 * embedded, and what is left. `messages_left` and `chats_left` both 0: every message is found by meaning.
 */
const meaning = v.optional(
  v.strictObject({
    model: text,
    model_available: v.boolean(),
    built: count,
    chunks_embedded: count,
    messages_embedded: count,
    /** Absent when messages were not looked at: the model is not downloaded. */
    messages_left: v.optional(count),
    chats_left: count,
    /** Why the step did not run or embedded nothing: the profile does not let it write, or no model. */
    skipped: v.optional(text),
  }),
)
export const messageSyncChat = v.strictObject({
  issue: v.optional(actionableError),
  resume: v.optional(v.strictObject({ before: v.optional(text) })),
  prepared: v.optional(catchUpPreparation),
  window_complete: v.optional(v.boolean()),
  requests: v.optional(count),
  chat: v.nullable(id),
  fetched: count,
  complete: v.boolean(),
  ranges: v.array(historyRange),
  reached_since: v.optional(v.literal(true)),
  reached_last: v.optional(v.literal(true)),
  stopped: v.optional(v.literal(true)),
  /** The history limits stopped the read: a group too large to read, or the window's start reached. */
  limited: v.optional(historyLimited),
  tasks,
  meaning,
  /** `--full-history`: the chat's pushed history is now kept in full; `false` when the store does not know the chat. */
  history_included: v.optional(v.boolean()),
})
export const messageSyncAll = v.strictObject({
  batch: v.optional(batchResult),
  chats: count,
  fetched: count,
  complete: v.boolean(),
  stopped: v.optional(v.literal(true)),
  items: v.array(
    v.strictObject({
      chat: id,
      title: v.nullable(text),
      fetched: count,
      complete: v.boolean(),
      current: v.optional(v.literal(true)),
      stopped: v.optional(v.literal(true)),
      error: v.optional(text),
      issue: v.optional(actionableError),
      limited: v.optional(historyLimited),
    }),
  ),
  /** How many chats the history limits left unread (big groups) or read only to the window's start; muted, unread. */
  limited: v.optional(v.strictObject({ group_too_large: count, older_than_window: count, muted: v.optional(count) })),
  tasks,
  meaning,
})
export const messageSyncStarted = v.strictObject({ job: id, pid: count, chat: text, log: text })
/** `messages sync --query`: what the messenger's server returned for the query, stored. */
export const messageSyncQuery = v.strictObject({
  query: text,
  calls: count,
  returned: count,
  /** Of them, the messages the store did not hold before. */
  new: count,
  complete: v.boolean(),
  failed: v.array(
    v.strictObject({
      chat: v.nullable(id),
      reason: v.picklist(["rate_limited", "search_failed", "time_or_abort_bound"]),
      error: v.optional(v.strictObject({ code: text, reason: v.optional(text) })),
    }),
  ),
})
export const messageSync = v.union([
  messageSyncEstimate,
  messageSyncWindowEstimate,
  messageSyncChat,
  messageSyncAll,
  messageSyncStarted,
  messageSyncQuery,
])
