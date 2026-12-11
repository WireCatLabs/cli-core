import { readFileSync, writeFileSync } from "node:fs"
import { autoIncrements, checksOf } from "../checks.mjs"

const model = JSON.parse(readFileSync(process.argv[2], "utf8"))
const HAND_WRITTEN = new Set(["search_terms", "search_term_trigrams", "schema_migrations"])

const camel = (s) => s.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase())

const DEFAULTS = {
  "system_events.count": 1,
  "tasks.revision": 1,
  "persons.owner": 0,
  "aliases.display": 0,
  "chats.searchable": 1,
  "chats.message_count": 0,
  "email_threads.emails_count": 0,
  "mail_rules.protected": 0,
  "documents.revision": 1,
  "notes.revision": 1,
  "reminders.revision": 1,
  "projects.tasks_count": 0,
  "vector_indexes.format": "float",
  "links.confirmed": 1,
  "accounts.scope": "personal",
  "projects.scope": "personal",
  "organizations.scope": "personal",
  "canonical_tags.kind": "tag",
  "taggings.main": 0,
  "searches.runs": 0,
  "pipelines.kind": "deal",
  "pipeline_stages.outcome": "open",
  "orders.direction": "purchase",
  "records.created_entity": 0,
  "contracts.auto_renew": 0,
  "pipeline_stages.base_confirmed": 0,
  "code_repositories.archived": 0,
  "code_repositories.status": "active",
  "code_revisions.files_status": "none",
  "code_revisions.files_queued": 0,
  "code_changes.draft": 0,
  "code_changes.files_status": "none",
  "code_changes.revisions_status": "none",
  "code_releases.prerelease": 0,
  "code_releases.revisions_status": "none",
  "code_sync_queue.resets": 0,
  "code_sync_queue.attempts": 0,
  "notification_deliveries.attempts": 0,
}
const CASCADE = new Set([
  "notification_deliveries.notification_id",
  "message_links.chat_id",
  "message_links.message_id",
  "message_links.parent_id",
  "conversations.chat_id",
  "conversations.first_message_id",
  "conversation_messages.conversation_id",
  "conversation_messages.message_id",
  "conversation_state.chat_id",
  "conversation_readiness.chat_id",
  "chunk_messages.chunk_id",
  "chunk_messages.first_message_id",
  "chunk_messages.last_message_id",
  "message_counter_observations.message_id",
])

// Today's index names, kept where the index is carried over.
const NAMES = {
  "chats:account_id,last_message_at DESC": "chats_by_recency",
  "messages:chat_id,sent_at DESC": "messages_by_time",
  "messages:chat_id,sent_at DESC WHERE starred = 1": "messages_starred_by_time",
  "messages:chat_id,reply_to_external_id": "messages_by_reply",
  "messages:account_id,external_id": "messages_by_account",
  "messages:id": "messages_to_normalize",
  "messages:id,account_id,chat_id,sender_identity_id,deleted_at,sent_at": "messages_by_id_scope",
  "emails:id,account_id,email_thread_id,from_identity_id,deleted_at": "emails_by_id_scope",
  "identity_revisions:identity_id,created_at": "identity_revisions_by_identity",
  "member_stays:chat_id,identity_id": "member_stays_open",
  "message_links:message_id,ifnull(parent_id, 0),source,kind,ifnull(build, 0)": "message_links_unique",
  "message_links:chat_id,build": "message_links_by_build",
  "links:kind,from_type,from_id,to_type,to_id,ifnull(anchor, ''),ifnull(role, ''),ifnull(account_id, 0)":
    "links_relationship_key",
  "conversations:chat_id,build,first_at": "conversations_by_chat",
  "conversation_chunks:content_hash": "conversation_chunks_by_hash",
  "reminders:account_id,state,due_at": "reminders_due",
  "links:target_folded": "links_unresolved",
  "searches:command,params": "searches_history",
  "searches:last_run_at DESC": "searches_by_last_run",
  "emails:account_id,sent_at DESC": "emails_by_time",
  "meetings:account_id,started_at DESC": "meetings_by_time",
  "events:starts_at": "events_by_time",
  "tasks:project_id,status,due_at": "tasks_by_status",
  "taggings:taggable_type,taggable_id WHERE main = 1": "taggings_main_topic",
  "involvements:person_id,occurred_at DESC": "involvements_by_person",
  "involvements:identity_id,occurred_at DESC": "involvements_by_identity",
  "aliases:aliasable_type,aliasable_id,ifnull(account_id, 0) WHERE display = 1": "aliases_displayed",
  "aliases:aliasable_type,aliasable_id": "aliases_by_aliasable_type_aliasable_id",
  "tasks:id WHERE close_reason IS NOT NULL AND close_reason_folded IS NULL": "tasks_close_reason_to_fold",
  "attachments:id WHERE local_path IS NOT NULL AND local_path_folded IS NULL": "attachments_local_path_to_fold",
  "meetings:id WHERE title IS NOT NULL AND title_folded IS NULL": "meetings_title_to_fold",
  "files:id WHERE path_folded IS NULL": "files_path_to_fold",
  "identities:id WHERE name IS NOT NULL AND name_folded IS NULL": "identities_name_to_fold",
  "chats:id WHERE title IS NOT NULL AND title_folded IS NULL": "chats_title_to_fold",
  "email_threads:id WHERE subject IS NOT NULL AND subject_folded IS NULL": "email_threads_subject_to_fold",
  "mailboxes:id WHERE name_folded IS NULL": "mailboxes_name_to_fold",
  "projects:id WHERE name_folded IS NULL": "projects_name_to_fold",
  "persons:id WHERE kind IS NULL": "persons_kind_to_work_out",
  "emails:id WHERE mail_type IS NULL": "emails_type_to_work_out",
  "emails:id WHERE mail_type IS NOT NULL AND sort_checked IS NULL": "emails_sort_to_check",
  "meetings:id WHERE join_url IS NOT NULL AND join_key IS NULL": "meetings_join_key_to_fill",
  "account_identities:identity_id WHERE address_book = 1": "account_identities_in_address_book",
  "emails:coalesce(json_extract(headers, '$.\"list-id\"'), json_extract(metadata, '$.listId'))": "emails_by_list_id",
  "emails:coalesce(sent_at, received_at)": "emails_by_sent_or_received",
  "code_repositories:account_id,full_name_folded": "code_repositories_by_name",
  "code_identities:account_id,login_folded": "code_identities_by_login",
  "code_identities:email WHERE email IS NOT NULL": "code_identities_by_email",
  "code_refs:account_id": "code_refs_by_account",
  "code_ref_heads:ref_id,observed_at DESC": "code_ref_heads_by_ref",
  "code_ref_heads:ref_id WHERE ended_at IS NULL": "code_ref_heads_current",
  "code_ref_heads:revision_id": "code_ref_heads_by_revision",
  "code_ref_heads:revision_external_id WHERE revision_id IS NULL": "code_ref_heads_unresolved",
  "code_revisions:account_id": "code_revisions_by_account",
  "code_revisions:repository_id,committed_at DESC": "code_revisions_by_time",
  "code_revisions:author_identity_id,committed_at": "code_revisions_by_author",
  "code_revisions:committer_identity_id": "code_revisions_by_committer",
  "code_revisions:account_id,agent,committed_at WHERE agent IS NOT NULL": "code_revisions_by_agent",
  "code_revision_parents:parent_id": "code_revision_parents_by_parent",
  "code_revision_parents:repository_id,parent_external_id": "code_revision_parents_by_sha",
  "code_revision_parents:repository_id WHERE parent_id IS NULL AND boundary_at IS NULL":
    "code_revision_parents_unresolved",
  "code_revision_files:repository_id,path,committed_at DESC,author_identity_id,revision_id":
    "code_revision_files_by_path",
  "code_revision_files:author_identity_id": "code_revision_files_by_author",
  "code_changes:repository_id,status,external_updated_at DESC": "code_changes_by_status",
  "code_changes:author_identity_id,external_created_at": "code_changes_by_author",
  "code_changes:merged_by_identity_id": "code_changes_by_merger",
  "code_changes:account_id,agent,external_created_at WHERE agent IS NOT NULL": "code_changes_by_agent",
  "code_changes:account_id,merged_at WHERE merged_at IS NOT NULL": "code_changes_by_merged",
  "code_changes:repository_id,merge_revision_external_id WHERE merge_revision_external_id IS NOT NULL":
    "code_changes_by_merge_revision",
  "code_change_files:repository_id,path": "code_change_files_by_path",
  "code_change_revisions:repository_id,revision_external_id": "code_change_revisions_by_sha",
  "code_change_revisions:repository_id,landed_external_id WHERE landed_external_id IS NOT NULL":
    "code_change_revisions_by_landed",
  "code_change_revisions:revision_id": "code_change_revisions_by_revision",
  "code_reviews:change_id,submitted_at": "code_reviews_by_change",
  "code_reviews:author_identity_id,submitted_at": "code_reviews_by_author",
  "code_comments:commentable_type,commentable_id,external_created_at": "code_comments_by_parent",
  "code_comments:account_id,commentable_type,commentable_external_id WHERE commentable_id IS NULL":
    "code_comments_unresolved",
  "code_comments:repository_id,external_created_at": "code_comments_by_repository",
  "code_comments:repository_id,path,external_created_at WHERE path IS NOT NULL": "code_comments_by_path",
  "code_comments:review_id": "code_comments_by_review",
  "code_comments:author_identity_id,external_created_at": "code_comments_by_author",
  "code_releases:repository_id,published_at DESC": "code_releases_by_time",
  "code_releases:author_identity_id": "code_releases_by_author",
  "code_relations:account_id": "code_relations_by_account",
  "code_relations:to_type,to_id,kind": "code_relations_by_target",
  "code_relations:account_id,to_type,target_external_ref WHERE to_id IS NULL": "code_relations_unresolved",
  "code_sync_queue:account_id,priority,order_at DESC,id WHERE given_up_at IS NULL": "code_sync_queue_next",
  "code_sync_queue:repository_id": "code_sync_queue_by_repository",
  "tracker_items:account_id WHERE out_of_scope_at IS NOT NULL": "tracker_items_out_of_scope",
}

const parseKey = (k) => {
  const m = k.match(/^([A-Z ]+?) \((.*)\)(?: WHERE (.*))?$/)
  const cols = [],
    parts = m[2]
  let depth = 0,
    cur = ""
  for (const ch of parts) {
    if (ch === "(") depth++
    if (ch === ")") depth--
    if (ch === "," && depth === 0) {
      cols.push(cur.trim())
      cur = ""
    } else cur += ch
  }
  cols.push(cur.trim())
  return { kind: m[1], cols, where: m[3] }
}
const colRef = (c) => {
  const desc = c.match(/^(\w+) DESC$/)
  if (desc) return `desc(table.${camel(desc[1])})`
  const fn = c.match(/^ifnull\((\w+), (0|'')\)$/)
  if (fn) return `sql\`ifnull(\${table.${camel(fn[1])}}, ${fn[2]})\``
  if (c.includes("(")) return `sql\`${c}\``
  return `table.${camel(c)}`
}
const keyCode = (t, k) => {
  const { kind, cols, where } = parseKey(k)
  const refs = cols.map(colRef).join(", ")
  const plain = `${t}:${cols.join(",")}`
  const name =
    NAMES[where ? `${plain} WHERE ${where}` : plain] ??
    NAMES[plain] ??
    `${t}_by_${cols.join("_").replace(/\W+/g, "_").toLowerCase()}`
  const w = where ? `.where(sql\`${where}\`)` : ""
  if (kind === "PRIMARY KEY") return `primaryKey({ columns: [${refs}] })`
  if (kind === "UNIQUE")
    return where || cols.some((c) => c.includes("("))
      ? `uniqueIndex("${name}").on(${refs})${w}`
      : `unique().on(${refs})`
  return `index("${name}").on(${refs})${w}`
}

const out = []
const tableVar = new Map(model.filter((t) => !t.virtual).map((t) => [t.name, camel(t.name)]))
for (const t of model) {
  if (t.virtual || HAND_WRITTEN.has(t.name)) continue
  const cols = t.cols
  const keyed = new Set((t.keys ?? []).filter((k) => k.startsWith("PRIMARY KEY")).flatMap((k) => parseKey(k).cols))
  const lines = cols.map((c) => {
    let s = `${camel(c.name)}: ${c.type === "blob" ? `blob("${c.name}", { mode: "buffer" })` : `${c.type}("${c.name}")`}`
    if (c.pk) s += c.name === "id" && autoIncrements(t) ? ".primaryKey({ autoIncrement: true })" : ".primaryKey()"
    else if (c.notnull || keyed.has(c.name)) s += ".notNull()"
    if (c.unique) s += ".unique()"
    if (c.generated) s += `.generatedAlwaysAs(sql\`${c.generated}\`, { mode: "virtual" })`
    const d = DEFAULTS[`${t.name}.${c.name}`]
    if (d !== undefined) s += `.default(${JSON.stringify(d)})`
    if (c.ref) {
      const [rt, rc] = c.ref.split(".")
      const self = rt === t.name ? "(): AnySQLiteColumn => " : "() => "
      const cascade = CASCADE.has(`${t.name}.${c.name}`) ? ', { onDelete: "cascade" }' : ""
      s += `.references(${self}${tableVar.get(rt)}.${camel(rc)}${cascade})`
    }
    return `    ${s},`
  })
  const keys = [...(t.keys ?? []), ...t.fkIndexes].map((k) => keyCode(t.name, k))
  const constraints = [...keys, ...checksOf(t).map(({ name, sql }) => `check("${name}", sql\`${sql}\`)`)]
  const body = `{\n${lines.join("\n")}\n  }`
  out.push(
    constraints.length
      ? `export const ${camel(t.name)} = sqliteTable(\n  "${t.name}",\n  ${body},\n  ${keys.length ? "(table)" : "()"} => [\n${constraints.map((c) => `    ${c},`).join("\n")}\n  ],\n)\n`
      : `export const ${camel(t.name)} = sqliteTable("${t.name}", ${body.replace(/\n {4}/g, "\n  ").replace(/\n {2}\}$/, "\n}")})\n`,
  )
}

const header = `import {
  type AnySQLiteColumn,
  blob,
  check,
  desc,
  index,
  integer,
  primaryKey,
  real,
  sql,
  sqliteTable,
  text,
  unique,
  uniqueIndex,
} from "./drizzle/core.js"
`
writeFileSync(process.argv[3], `${header}\n${out.join("\n")}`)
console.log(out.length, "tables")
