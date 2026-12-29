import type { Migration } from "../migrations.js"
import { GENERATED } from "./migrations.generated.js"
import { isDerivedTable } from "./rollback-copy.js"

/**
 * Every folder drizzle-kit generated, in order, and the schema version it becomes. Consecutive
 * folders may share a version — a generated one and a `--custom` one for its triggers — and are
 * applied as one migration, one `schema_migrations` row. The initial folder holds both: the SQL drizzle-kit
 * generated and, after it, the FTS5 tables, triggers and seed rows it cannot. The version and
 * `minCompatible` are ours, not Drizzle's: `schema_migrations` is the only log, and every build
 * already installed decides by it.
 */
export interface ManifestEntry {
  name: string
  version: number
  minCompatible: number
  /** Required on a version that raises `minCompatible`: the base tables it changes (`Migration.tables`). */
  tables?: string[]
  /** On a version after 79 that raises `minCompatible`: the earlier expand version it contracts (`manifest.test.ts`). */
  contracts?: number
  /** Instead of `contracts`, when a raise cannot wait: the written reason, printed by the test. */
  emergency?: string
  /** `Migration.readsWithout`: its statements only create or drop indexes. */
  readsWithout?: true
}

const V31_TABLES = [
  "accounts",
  "account_identities",
  "agent_actions",
  "aliases",
  "attachments",
  "bot_updates",
  "chats",
  "documents",
  "email_threads",
  "emails",
  "facts",
  "links",
  "mail_rules",
  "mailboxes",
  "meeting_series",
  "meetings",
  "memories",
  "messages",
  "notes",
  "projects",
  "proposed_actions",
  "reminders",
  "store_settings",
  "sync_cursors",
  "syncs",
  "taggings",
]

/** Version 56 rewrites CRM links and folds duplicates, which an older build would write again. */
const V56_TABLES = ["links", "proposed_actions"]

/**
 * Version 78 renames the agents' `bot` to `agent` in every pointer pair and ref, so `bot:` can name sender bots: a build
 * before it would read a sender bot's `bot:` as an agent and write agents as `bot` again. `persons` is here for the
 * triggers that clear a person's kind when a record, an assignment or a deal link they hold changes type.
 */
const V78_TABLES = [
  "agent_actions",
  "aliases",
  "attachments",
  "catalog_items",
  "contracts",
  "deals",
  "decisions",
  "document_annotation_transfers",
  "enrichments",
  "entity_link_events",
  "facts",
  "financial_accounts",
  "financial_transactions",
  "invoices",
  "leads",
  "link_reviews",
  "links",
  "mail_sort_effects",
  "memories",
  "notes",
  "orders",
  "payment_allocations",
  "payments",
  "persons",
  "pipeline_stage_changes",
  "projects",
  "proposed_actions",
  "record_relations",
  "records",
  "subscription_prices",
  "subscriptions",
  "tag_consolidations",
  "taggings",
  "task_assignments",
  "task_events",
  "task_pairs",
  "tasks",
]

/**
 * Version 79 gives memo's ids the name `wcat`: an older build would write a second bulk box and envelope boxes beside
 * the renamed ones, and register the old bot handles again.
 */
const V79_TABLES = ["bots", "mail_sort_rules", "mailboxes", "store_settings", "templates", "templates_history"]

/** Version 73 makes every base table with an integer `id` AUTOINCREMENT, by copying it: all of them change. */
const V73_TABLES = [
  "accounts",
  "agent_actions",
  "attachments",
  "bot_updates",
  "bots",
  "calendar_entries",
  "catalog_items",
  "chats",
  "content_authors",
  "content_metrics",
  "content_posts",
  "content_terms",
  "contracts",
  "crm_fields",
  "deals",
  "decisions",
  "document_revisions",
  "documents",
  "email_threads",
  "emails",
  "facts",
  "files",
  "financial_accounts",
  "financial_transactions",
  "identities",
  "identity_revisions",
  "invoice_lines",
  "invoices",
  "leads",
  "link_reviews",
  "link_revisions",
  "links",
  "mail_rules",
  "meeting_chat_messages",
  "meeting_participants",
  "meeting_series",
  "meeting_summaries",
  "meeting_transcript_rows",
  "meeting_transcripts",
  "meetings",
  "memories",
  "messages",
  "notes",
  "order_lines",
  "orders",
  "organizations",
  "payments",
  "poll_votes",
  "projects",
  "proposed_actions",
  "records",
  "searches",
  "subscription_prices",
  "subscriptions",
  "syncs",
  "tag_consolidations",
  "taggings",
  "task_events",
  "task_pairs",
  "tasks",
  "tracker_items",
  "aliases",
  "calendar_entry_participants",
  "calendar_entry_revisions",
  "calendars",
  "canonical_tags",
  "chat_events",
  "chat_revision_source",
  "chat_revisions",
  "content_channels",
  "content_post_revisions",
  "conversations",
  "crm_files",
  "decision_requests",
  "document_changes",
  "email_recipients",
  "entity_link_events",
  "event_series",
  "events",
  "fact_removals",
  "identity_link_events",
  "mailboxes",
  "member_observations",
  "member_stays",
  "message_links",
  "message_reactions",
  "message_revisions",
  "message_transcripts",
  "note_revisions",
  "organization_identities",
  "payment_allocations",
  "persons",
  "pipeline_stage_changes",
  "pipeline_stages",
  "pipelines",
  "places",
  "record_relations",
  "reminders",
  "task_assignments",
  "templates_history",
  "transaction_splits",
]

/** One migration creates the whole schema; every later one is added as the next version. */
export const MANIFEST: ManifestEntry[] = [
  { name: "20261010184427_initial", version: 1, minCompatible: 1 },
  { name: "20261011035353_version-2-facts", version: 2, minCompatible: 1 },
  { name: "20261011035430_version-2-facts-from-memories", version: 2, minCompatible: 1 },
  { name: "20261011115708_version-3-vocabulary", version: 3, minCompatible: 1 },
  { name: "20261011172120_version-4-task-next-check", version: 4, minCompatible: 1 },
  { name: "20261013090001_version-5-file-name-words", version: 5, minCompatible: 1 },
  { name: "20261013201057_version-6-query-tree-keys", version: 6, minCompatible: 1 },
  { name: "20261013215247_version-7-mentions", version: 7, minCompatible: 1 },
  { name: "20261013215251_version-7-mentions-triggers", version: 7, minCompatible: 1 },
  { name: "20261014100438_version-8-folded-names", version: 8, minCompatible: 1 },
  { name: "20261014105203_version-9-folded-fill", version: 9, minCompatible: 1 },
  { name: "20261014123446_version-10-mentions-in-attachments", version: 10, minCompatible: 1 },
  { name: "20261014125554_version-11-organization-identities", version: 11, minCompatible: 1 },
  { name: "20261014195259_version-12-mail-rules", version: 12, minCompatible: 1 },
  { name: "20261014204055_version-13-task-fields", version: 13, minCompatible: 1 },
  { name: "20261014222837_version-14-task-words", version: 14, minCompatible: 1 },
  { name: "20261014222841_version-14-task-words-triggers", version: 14, minCompatible: 1 },
  { name: "20261015010543_version-15-task-pairs", version: 15, minCompatible: 1 },
  { name: "20261015014428_version-16-mentions-in-other-texts", version: 16, minCompatible: 1 },
  { name: "20261016091439_version-17-agent-close", version: 17, minCompatible: 1 },
  { name: "20261016205235_version-18-places", version: 18, minCompatible: 1 },
  { name: "20261017000856_version-19-mail-sender-score", version: 19, minCompatible: 1 },
  { name: "20261017095620_version-20-poll-votes", version: 20, minCompatible: 1 },
  { name: "20261017141028_version-21-document-annotation-transfers", version: 21, minCompatible: 1 },
  { name: "20261017212239_version-22-mail-demoted", version: 22, minCompatible: 1 },
  { name: "20261018024850_version-23-chat-events", version: 23, minCompatible: 1 },
  { name: "20261018061512_version-24-message-stars", version: 24, minCompatible: 1 },
  { name: "20261018063952_version-24-message-stars-index", version: 24, minCompatible: 1 },
  { name: "20261019115025_version-25-chat-revisions", version: 25, minCompatible: 1 },
  { name: "20261019115027_version-25-chat-revisions-triggers", version: 25, minCompatible: 1 },
  { name: "20261021214318_version-26-message-reactions", version: 26, minCompatible: 1 },
  { name: "20261021221808_version-27-message-delivery", version: 27, minCompatible: 1 },
  { name: "20261021224625_version-28-chat-state", version: 28, minCompatible: 1 },
  { name: "20261023105057_version-29-transcript-words", version: 29, minCompatible: 1 },
  { name: "20261023105101_version-29-transcript-words-triggers", version: 29, minCompatible: 1 },
  {
    name: "20261025064253_version-30-reviewed-tag-consolidation",
    version: 30,
    minCompatible: 30,
    tables: ["tags", "auto_tag_claims"],
  },
  { name: "20261025064302_version-30-resolved-tag-view", version: 30, minCompatible: 30 },
  { name: "20261025070402_version-31-drive-account", version: 31, minCompatible: 31, tables: V31_TABLES },
  {
    name: "20261025071848_version-32-files",
    version: 32,
    minCompatible: 32,
    tables: ["accounts", "documents", "identities", "store_settings"],
  },
  { name: "20261025071850_version-32-files-data", version: 32, minCompatible: 32 },
  { name: "20261025072643_version-33-calendars", version: 33, minCompatible: 32 },
  { name: "20261025072644_version-33-calendars-triggers", version: 33, minCompatible: 32 },
  { name: "20261025182500_version-34-vector-index", version: 34, minCompatible: 34, tables: [] },
  { name: "20261025182501_version-34-vector-index-triggers", version: 34, minCompatible: 34 },
  { name: "20261027102259_version-35-calendar-neutral", version: 35, minCompatible: 34 },
  { name: "20261027102302_version-35-calendar-neutral-data", version: 35, minCompatible: 34 },
  { name: "20261029162435_version-36-attachment-contact", version: 36, minCompatible: 34 },
  { name: "20261029180959_version-37-identity-phone", version: 37, minCompatible: 34 },
  { name: "20261029181000_version-37-contact-mention-triggers", version: 37, minCompatible: 34 },
  { name: "20261029224106_version-38-folded-names", version: 38, minCompatible: 34 },
  { name: "20261029224107_version-38-folded-triggers", version: 38, minCompatible: 34 },
  { name: "20261030114008_version-39-email-locations", version: 39, minCompatible: 34 },
  { name: "20261030225520_version-40-note-trigrams", version: 40, minCompatible: 34 },
  { name: "20261031230945_version-41-task-fields", version: 41, minCompatible: 34 },
  { name: "20261101002523_version-42-task-revision", version: 42, minCompatible: 34 },
  { name: "20261101011859_version-43-memory-project", version: 43, minCompatible: 34 },
  { name: "20261102050533_version-44-relationship-purpose", version: 44, minCompatible: 34 },
  { name: "20261102050534_version-44-suggested-links-move", version: 44, minCompatible: 34 },
  { name: "20261102173102_version-45-finance", version: 45, minCompatible: 34 },
  { name: "20261102173113_version-45-finance-rules", version: 45, minCompatible: 34 },
  { name: "20261102185954_version-46-payment-facts", version: 46, minCompatible: 34 },
  { name: "20261102192959_version-47-records", version: 47, minCompatible: 34 },
  { name: "20261102222340_version-48-test-accounts", version: 48, minCompatible: 34 },
  { name: "20261104232153_version-49-relation-amounts", version: 49, minCompatible: 34 },
  { name: "20261105125314_version-50-orders", version: 50, minCompatible: 34 },
  { name: "20261105125315_version-50-orders-rules", version: 50, minCompatible: 34 },
  { name: "20261105144549_version-51-task-links", version: 51, minCompatible: 34 },
  { name: "20261106010504_version-52-deals", version: 52, minCompatible: 34 },
  { name: "20261106010507_version-52-deals-rules", version: 52, minCompatible: 34 },
  { name: "20261106165009_version-53-crm-pipelines", version: 53, minCompatible: 34 },
  { name: "20261106225547_version-54-crm-fields", version: 54, minCompatible: 34 },
  { name: "20261107032742_version-55-decision-requests", version: 55, minCompatible: 34 },
  { name: "20261107043407_version-55-decision-requests-index", version: 55, minCompatible: 34 },
  { name: "20261107162427_version-56-relationship-links", version: 56, minCompatible: 56, tables: V56_TABLES },
  { name: "20261107162448_version-56-relationship-links-history", version: 56, minCompatible: 56, tables: V56_TABLES },
  { name: "20261107163245_version-56-relationship-links-key", version: 56, minCompatible: 56, tables: V56_TABLES },
  { name: "20261108010753_version-57-business", version: 57, minCompatible: 56 },
  { name: "20261108010754_version-57-business-rules", version: 57, minCompatible: 56 },
  { name: "20261108104659_version-58-enrichments", version: 58, minCompatible: 56 },
  { name: "20261108104701_version-58-enrichments-deletes", version: 58, minCompatible: 56 },
  { name: "20261108165309_version-59-templates", version: 59, minCompatible: 56 },
  { name: "20261108190101_version-60-base-stages", version: 60, minCompatible: 56 },
  { name: "20261109170741_version-61-people-ties", version: 61, minCompatible: 56 },
  { name: "20261110005159_version-62-person-kinds", version: 62, minCompatible: 56 },
  { name: "20261110005200_version-62-person-kinds-triggers", version: 62, minCompatible: 56 },
  { name: "20261110020704_version-63-people-ties-messages-crm", version: 63, minCompatible: 56 },
  { name: "20261110084658_version-64-deal-link-triggers", version: 64, minCompatible: 56 },
  { name: "20261110182602_version-65-found-task-titles", version: 65, minCompatible: 56 },
  { name: "20261110233711_version-66-identity-name-trigger", version: 66, minCompatible: 56 },
  { name: "20261113154357_version-67-fact-removals-call-fields", version: 67, minCompatible: 56 },
  { name: "20261116204138_version-68-crm-files", version: 68, minCompatible: 56 },
  { name: "20261116204204_version-68-crm-file-words", version: 68, minCompatible: 56 },
  { name: "20261117015456_version-69-conversation-readiness", version: 69, minCompatible: 56 },
  { name: "20261117015457_version-69-conversation-readiness-triggers", version: 69, minCompatible: 56 },
  { name: "20261117211410_version-70-tracker-items", version: 70, minCompatible: 56 },
  { name: "20261117211414_version-70-tracker-item-words", version: 70, minCompatible: 56 },
  { name: "20261118230213_version-71-content", version: 71, minCompatible: 56 },
  { name: "20261118230214_version-71-content-words", version: 71, minCompatible: 56 },
  { name: "20261123022342_version-72-document-history", version: 72, minCompatible: 56 },
  { name: "20261123022347_version-72-document-changes-trigger", version: 72, minCompatible: 56 },
  { name: "20261123230507_version-73-autoincrement", version: 73, minCompatible: 73, tables: V73_TABLES },
  { name: "20261125025700_version-74-sender-bots", version: 74, minCompatible: 73 },
  { name: "20261125025709_version-74-sender-bot-triggers", version: 74, minCompatible: 73 },
  { name: "20261125111113_version-75-bot-identities", version: 75, minCompatible: 73 },
  { name: "20261125111118_version-75-bot-identities-moved", version: 75, minCompatible: 73 },
  { name: "20261125183530_version-76-mail-types", version: 76, minCompatible: 73 },
  { name: "20261125183555_version-76-mail-type-triggers", version: 76, minCompatible: 73 },
  { name: "20261125205013_version-77-mail-sort-rules", version: 77, minCompatible: 73 },
  { name: "20261125205014_version-77-mail-sort-triggers", version: 77, minCompatible: 73 },
  { name: "20261125231505_version-78-agent-refs", version: 78, minCompatible: 78, tables: V78_TABLES },
  { name: "20261128151949_version-79-wcat-ids", version: 79, minCompatible: 79, tables: V79_TABLES },
  { name: "20261129184616_version-80-one-way-dialogs", version: 80, minCompatible: 79 },
  { name: "20261129205710_version-81-title-trigrams", version: 81, minCompatible: 79 },
  { name: "20261130044328_version-82-search-indexes", version: 82, minCompatible: 79, readsWithout: true },
  { name: "20261201015807_version-83-code", version: 83, minCompatible: 79 },
  { name: "20261201015809_version-83-code-words", version: 83, minCompatible: 79 },
  { name: "20261201035008_version-84-tracker-key-folded", version: 84, minCompatible: 79 },
  { name: "20261201063600_version-85-tracker-out-of-scope", version: 85, minCompatible: 79 },
  { name: "20261202234127_version-86-organization-merges", version: 86, minCompatible: 79 },
  { name: "20261203004853_version-87-system-events", version: 87, minCompatible: 79 },
  { name: "20261203020821_version-88-recording-rules", version: 88, minCompatible: 79 },
  { name: "20261203041237_version-89-notifications", version: 89, minCompatible: 79 },
  { name: "20261205020756_version-90-record-units", version: 90, minCompatible: 79 },
  { name: "20261209092756_version-91-vector-redo-model", version: 91, minCompatible: 79 },
  { name: "20261209092759_version-91-vector-redo-model-triggers", version: 91, minCompatible: 79 },
  { name: "20261209212814_version-92-dialog-partner-kind", version: 92, minCompatible: 79 },
  { name: "20261210024921_version-93-source-involvements", version: 93, minCompatible: 79 },
  { name: "20261210051734_version-94-content-author-involvements", version: 94, minCompatible: 79 },
  { name: "20261211140914_version-95-int8-vector-index", version: 95, minCompatible: 79 },
  { name: "20261229055741_version-96-queue-triggers-under-upsert", version: 96, minCompatible: 79 },
]

export const generatedMigrations = (
  manifest: ManifestEntry[] = MANIFEST,
  generated: { name: string; statements: string[] }[] = GENERATED,
): Migration[] => {
  const migrations: Migration[] = []
  for (const entry of manifest) {
    if (!Number.isSafeInteger(entry.minCompatible) || entry.minCompatible < 1 || entry.minCompatible > entry.version)
      throw new Error("each migration requires an explicit valid minCompatible")
    const found = generated.find(({ name }) => name === entry.name)
    if (!found) throw new Error(`migration ${entry.name} is in the manifest and not in the bundle — run pnpm db:bundle`)
    const last = migrations.at(-1)
    if (last && last.version !== entry.version && entry.minCompatible < last.minCompatible)
      throw new Error("migration minCompatible cannot decrease")
    const derived = entry.tables?.filter(isDerivedTable) ?? []
    if (derived.length > 0)
      throw new Error(
        `migration ${entry.version} names derived tables (${derived.join(", ")}); they are rebuilt, never copied`,
      )
    if (last?.version !== entry.version) {
      if (last && entry.minCompatible > last.minCompatible && entry.tables === undefined)
        throw new Error(
          `migration ${entry.version} raises minCompatible, so it names the base tables it changes (tables)`,
        )
      migrations.push({
        version: entry.version,
        minCompatible: entry.minCompatible,
        statements: [...found.statements],
        ...(entry.tables ? { tables: [...entry.tables] } : {}),
        ...(entry.readsWithout ? { readsWithout: true as const } : {}),
      })
    } else if (last.minCompatible !== entry.minCompatible) {
      throw new Error(`the rows of version ${entry.version} disagree on minCompatible`)
    } else if (entry.readsWithout !== last.readsWithout) {
      throw new Error(`the rows of version ${entry.version} disagree on readsWithout`)
    } else if (entry.tables && JSON.stringify(entry.tables) !== JSON.stringify(last.tables)) {
      throw new Error(`the rows of version ${entry.version} disagree on tables`)
    } else {
      last.statements.push(...found.statements)
    }
  }
  for (const { version, statements, readsWithout } of migrations)
    if (readsWithout && !statements.every((statement) => INDEX_ONLY.test(statement.trim())))
      throw new Error(`migration ${version} is readsWithout, so its statements only create or drop indexes`)
  return migrations
}

const INDEX_ONLY = /^(CREATE INDEX|DROP INDEX IF EXISTS) `?\w+`?( ON `?\w+`? \([^;]*\))?;?$/
