import { RECORD_TABLES } from "../../domain/record-types.js"
import type { CacheDatabase } from "../driver.js"

/**
 * Every type a `<name>_type` pointer may hold, and the table its `<name>_id` names. A writer that needs
 * a new type adds it here first; `entity-types.test.ts` holds every literal in the store's SQL to this list.
 */
export const ENTITY_TABLES = {
  ...RECORD_TABLES,
  account: "accounts",
  attachment: "attachments",
  agent: "bots",
  calendar_entry: "calendar_entries",
  chat: "chats",
  code_change: "code_changes",
  code_comment: "code_comments",
  code_identity: "code_identities",
  code_ref: "code_refs",
  code_release: "code_releases",
  code_repository: "code_repositories",
  code_review: "code_reviews",
  code_revision: "code_revisions",
  conversation: "conversations",
  document: "documents",
  document_picture: "documents",
  email: "emails",
  email_enrichment: "emails",
  email_thread: "email_threads",
  event: "events",
  event_series: "event_series",
  fact: "facts",
  file: "files",
  identity: "identities",
  image: "attachments",
  meeting: "meetings",
  meeting_transcript: "meeting_transcripts",
  meeting_transcript_row: "meeting_transcript_rows",
  memory: "memories",
  message: "messages",
  note: "notes",
  place: "places",
  post: "content_posts",
  tag: "canonical_tags",
  task: "tasks",
  tracker_item: "tracker_items",
} as const

export type EntityType = keyof typeof ENTITY_TABLES

export const isEntityType = (type: string): type is EntityType => Object.hasOwn(ENTITY_TABLES, type)

export interface OrphanPointers {
  table: string
  pointer: string
  type: string
  /** Pointers whose row is gone, or every pointer of a type the list does not know. */
  count: number
  known: boolean
}

/** Each `<name>_type` + `<name>_id` pair in the store, found from the tables so a new one is checked too. */
export const pointerPairs = (database: CacheDatabase): { table: string; pointer: string }[] =>
  database
    .prepare(
      "SELECT m.name AS tbl, substr(c.name, 1, length(c.name) - 5) AS pointer FROM sqlite_master m " +
        "JOIN pragma_table_info(m.name) c ON c.name LIKE '%\\_type' ESCAPE '\\' " +
        // record_relations' target_type and target_id name a record of a source, not an entity.
        "WHERE m.type = 'table' AND m.name <> 'record_relations' AND EXISTS (SELECT 1 FROM pragma_table_info(m.name) i " +
        "WHERE i.name = substr(c.name, 1, length(c.name) - 5) || '_id') ORDER BY m.name, c.cid",
    )
    .all()
    .map((row) => ({ table: String(row.tbl), pointer: String(row.pointer) }))

/** Per table, pointer and type: how many pointers name no row. Reports, never repairs. */
export const orphanPointers = (database: CacheDatabase): OrphanPointers[] =>
  pointerPairs(database).flatMap(({ table, pointer }) =>
    database
      .prepare(`SELECT DISTINCT ${pointer}_type AS type FROM ${table} WHERE ${pointer}_type IS NOT NULL ORDER BY type`)
      .all()
      .map((row) => String(row.type))
      .map((type) => {
        const known = isEntityType(type)
        const missing = known
          ? `AND p.${pointer}_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${ENTITY_TABLES[type]} t WHERE t.id = p.${pointer}_id)`
          : ""
        const count = Number(
          database.prepare(`SELECT count(*) AS n FROM ${table} p WHERE p.${pointer}_type = ? ${missing}`).get(type)?.n,
        )
        return { table, pointer, type, count, known }
      })
      .filter(({ count }) => count > 0),
  )
