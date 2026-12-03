import { c, fk, id, meta, ts } from "./columns.mjs"

/** What is made of a meeting: summaries, and the recording rules with their ledger (store version 87). */
export const recordingTables = [
  {
    name: "meeting_summaries",
    doc: "A summary of a meeting, from the provider's AI, a bot, the owner or an LLM run here.",
    cols: [
      id(),
      fk("meeting_id", "meetings", { notnull: true }),
      c("source", "text", { notnull: true, note: "zoom-ai, fireflies, owner, llm" }),
      c("title", "text"),
      c("overview", "text"),
      c("sections", "text", { note: "JSON: [{label, text}]" }),
      c("next_steps", "text", { note: "JSON: [text]" }),
      c("content", "text", { note: "the provider's full text" }),
      c("doc_url", "text"),
      c("external_created_at", "integer"),
      c("external_updated_at", "integer"),
      meta(),
      ...ts(),
    ],
    keys: ["UNIQUE (meeting_id, source)"],
  },
  {
    name: "recording_rules",
    doc: "A rule of the owner that turns recorded calls and meetings into notes, tasks and posts: which sources and recordings, the steps with their prompts and models, where the results go, and the limits.",
    cols: [
      id(),
      c("name", "text", { notnull: true, unique: true, note: "the owner's name for it" }),
      c("body", "text", {
        notnull: true,
        note: "JSON: `sources`, `match`, `trigger`, `transcribe`, `steps`, `deliver`, `limits`, `ask_first`",
      }),
      c("enabled", "integer", { notnull: true, note: "0: kept, not run" }),
      ...ts(),
      c("updated_by", "text", { notnull: true, note: "the program that saved it last" }),
    ],
  },
  {
    name: "recording_outcomes",
    doc: "One step or delivery of a recording rule on one recording, per attempt: the ledger that makes each happen once, and the run log.",
    cols: [
      id(),
      fk("rule_id", "recording_rules", { notnull: true }),
      c("recording_key", "text", {
        notnull: true,
        note: "`<provider>:<account>/<provider id>`; stays when the store's meeting id changes",
      }),
      c("meeting_id", "integer", { note: "the meeting it was, for display; not kept in step with the meeting" }),
      c("kind", "text", { notnull: true, note: "`step` or `delivery`" }),
      c("what", "text", { notnull: true, note: "the step id, or the destination such as `crm:b24/work`" }),
      c("attempt", "integer", { notnull: true, note: "1, then one more per retry" }),
      c("status", "text", {
        notnull: true,
        note: "`pending`, `done`, `proposed`, `rejected`, `skipped`, `failed`, `outcome_unknown`",
      }),
      c("ref", "text", { note: "what it made: a CRM activity id, a page, a file path" }),
      c("error", "text", { note: "JSON: `code`, `message`, `hint` and the details, when it failed or was skipped" }),
      c("output", "text", { note: "JSON: a proposal's text, or a pending step's prepared input" }),
      c("prompt_version", "text", { note: "a short hash of the prompt body, or `shipped`" }),
      c("model", "text"),
      c("tokens", "integer", { note: "as the model reported them" }),
      c("cost", "real", { note: "USD, from the model's prices when known" }),
      ...ts(),
    ],
    keys: ["UNIQUE (rule_id, recording_key, kind, what, attempt)", "INDEX (status)", "INDEX (meeting_id)"],
  },
]
