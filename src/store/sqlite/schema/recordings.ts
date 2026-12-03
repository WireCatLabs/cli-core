import { check, index, integer, real, sql, sqliteTable, text, unique } from "../drizzle/core.js"

/** The owner's rules that turn recorded calls and meetings into notes, tasks and posts elsewhere. */
export const recordingRules = sqliteTable(
  "recording_rules",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    name: text("name").notNull().unique(),
    body: text("body").notNull(),
    enabled: integer("enabled").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    updatedBy: text("updated_by").notNull(),
  },
  () => [check("recording_rules_body_json", sql`"body" IS NULL OR json_valid("body")`)],
)

/**
 * One step or delivery of one rule on one recording, per attempt. Keyed on the provider's own id, not the store's:
 * a removed and re-synced account gets new meeting ids, and a ledger on those would post the same comment again.
 */
export const recordingOutcomes = sqliteTable(
  "recording_outcomes",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    ruleId: integer("rule_id")
      .notNull()
      .references(() => recordingRules.id),
    recordingKey: text("recording_key").notNull(),
    meetingId: integer("meeting_id"),
    kind: text("kind").notNull(),
    what: text("what").notNull(),
    attempt: integer("attempt").notNull(),
    status: text("status").notNull(),
    ref: text("ref"),
    error: text("error"),
    output: text("output"),
    promptVersion: text("prompt_version"),
    model: text("model"),
    tokens: integer("tokens"),
    cost: real("cost"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    unique().on(table.ruleId, table.recordingKey, table.kind, table.what, table.attempt),
    index("recording_outcomes_by_status").on(table.status),
    index("recording_outcomes_by_meeting_id").on(table.meetingId),
    check("recording_outcomes_error_json", sql`"error" IS NULL OR json_valid("error")`),
    check("recording_outcomes_output_json", sql`"output" IS NULL OR json_valid("output")`),
  ],
)
