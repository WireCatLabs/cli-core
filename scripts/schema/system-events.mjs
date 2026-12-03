import { c, id } from "./columns.mjs"

const systemEventsTable = {
  name: "system_events",
  doc: "What happened in the tools that a person or an agent would act on: a sync started, finished or failed, a sign-in expired, a schedule ran, a serve came or went, the store migrated, was reset or restored. Typed by the registry in `src/system-events/types.ts`, with no content: codes, counts, durations and refs only. A repeat of the same type and subject within the type's collapse window adds to `count` on the last row. Not `events` (the calendar), `chat_events`, `task_events` or a run record's trace.",
  cols: [
    { ...id(), note: "the event's `seq`: never handed out twice, so a reader's cursor never points at another event" },
    c("type", "text", { notnull: true, note: "`<area>.<what>`, such as `sync.failed`; one of the registry's" }),
    c("category", "text", {
      notnull: true,
      note: "`sync`, `schedule`, `auth`, `server`, `store`, `webhook`, `notification` or `audit`",
    }),
    c("level", "text", { notnull: true, note: "`info`, `notice`, `warning` or `error`" }),
    c("tool", "text", { notnull: true, note: "the CLI that wrote it: `tg`, `mail`, `wcat`" }),
    c("profile", "text", { note: "the profile name; null for a store-wide event" }),
    c("account_id", "integer", {
      note: "the account it is about; no foreign key, as the bot tables: an older build purging an account does not know this table",
    }),
    c("subject", "text", { note: "a ref: `account:3`, `schedule:morning`" }),
    c("run", "text", { note: "the run record's id, when one exists" }),
    c("data", "text", { note: "JSON: only the keys the registry allows for the type" }),
    c("count", "integer", { notnull: true, note: "how many times it happened within the collapse window" }),
    c("at", "integer", { notnull: true, note: "the first occurrence, epoch milliseconds" }),
    c("last_at", "integer", { notnull: true, note: "the last collapsed occurrence, epoch milliseconds" }),
  ],
  keys: ["INDEX (type, at)", "INDEX (level, at)"],
}

export const systemEventsTables = [systemEventsTable]
