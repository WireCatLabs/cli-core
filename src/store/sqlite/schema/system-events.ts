import { check, index, integer, sql, sqliteTable, text } from "../drizzle/core.js"

export const systemEvents = sqliteTable(
  "system_events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    type: text("type").notNull(),
    category: text("category").notNull(),
    level: text("level").notNull(),
    tool: text("tool").notNull(),
    profile: text("profile"),
    accountId: integer("account_id"),
    subject: text("subject"),
    run: text("run"),
    data: text("data"),
    count: integer("count").notNull().default(1),
    at: integer("at").notNull(),
    lastAt: integer("last_at").notNull(),
  },
  (table) => [
    index("system_events_by_type_at").on(table.type, table.at),
    index("system_events_by_level_at").on(table.level, table.at),
    check("system_events_data_json", sql`"data" IS NULL OR json_valid("data")`),
  ],
)
