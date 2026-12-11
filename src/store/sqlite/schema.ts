import {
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
import { canonicalTags } from "./schema/canonical-tags.js"

/**
 * The store's base tables — what `drizzle-kit generate` diffs against. Every column is explained in
 * `docs/storage/schema.md`; the two must agree. A change here becomes a migration, under the rules at the
 * top of `../migrations.ts`. FTS5 tables, their triggers and the `WITHOUT ROWID` search-term tables are not
 * modelled by Drizzle and live in hand-written SQL.
 */
export const accounts = sqliteTable(
  "accounts",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    provider: text("provider").notNull(),
    externalId: text("external_id").notNull(),
    name: text("name"),
    createdAt: integer("created_at").notNull(),
    settings: text("settings"),
    status: text("status"),
    updatedAt: integer("updated_at").notNull(),
    scope: text("scope").notNull().default("personal"),
    organizationId: integer("organization_id").references(() => organizations.id),
  },
  (table) => [
    unique().on(table.provider, table.externalId),
    index("accounts_by_organization_id").on(table.organizationId),
    check("accounts_settings_json", sql`"settings" IS NULL OR json_valid("settings")`),
  ],
)

/** Per account, what a sync remembers between runs: a delta marker, when a list was last complete. */
export const syncCursors = sqliteTable(
  "sync_cursors",
  {
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    key: text("key").notNull(),
    value: text("value").notNull(),
    updatedAt: integer("updated_at").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.accountId, table.key] })],
)

export const syncRanges = sqliteTable(
  "sync_ranges",
  {
    chatId: integer("chat_id")
      .notNull()
      .references(() => chats.id),
    fromKey: integer("from_key").notNull(),
    toKey: integer("to_key").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.chatId, table.fromKey] })],
)

/** Who is fetching a stretch of a chat right now, so two processes do not fetch the same pages. */
export const fetchLeases = sqliteTable(
  "fetch_leases",
  {
    chatId: integer("chat_id")
      .notNull()
      .references(() => chats.id),
    anchor: text("anchor").notNull(),
    holder: text("holder").notNull(),
    expiresAt: integer("expires_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.chatId, table.anchor] })],
)

export const botUpdates = sqliteTable(
  "bot_updates",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    externalId: text("external_id").notNull(),
    kind: text("kind").notNull(),
    payload: text("payload").notNull(),
    receivedAt: integer("received_at").notNull(),
    handledAt: integer("handled_at"),
    error: text("error"),
    replayedAt: integer("replayed_at"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    unique().on(table.accountId, table.externalId),
    index("bot_updates_by_account_id_received_at_desc").on(table.accountId, desc(table.receivedAt)),
    check("bot_updates_payload_json", sql`"payload" IS NULL OR json_valid("payload")`),
  ],
)

export const syncs = sqliteTable(
  "syncs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    kind: text("kind").notNull(),
    startedAt: integer("started_at").notNull(),
    finishedAt: integer("finished_at"),
    status: text("status").notNull(),
    counts: text("counts"),
    error: text("error"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    index("syncs_by_account_id").on(table.accountId),
    check("syncs_counts_json", sql`"counts" IS NULL OR json_valid("counts")`),
  ],
)

export const persons = sqliteTable(
  "persons",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    name: text("name"),
    owner: integer("owner").notNull().default(0),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    kind: text("kind"),
    nameOrder: text("name_order"),
    messagesFrom: integer("messages_from"),
    taskCount: integer("task_count"),
    lastContact: integer("last_contact"),
  },
  (table) => [
    index("persons_by_kind").on(table.kind),
    index("persons_kind_to_work_out").on(table.id).where(sql`kind IS NULL`),
  ],
)

export const identities = sqliteTable(
  "identities",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    provider: text("provider").notNull(),
    externalId: text("external_id").notNull(),
    username: text("username"),
    name: text("name"),
    bot: integer("bot"),
    phoneHmac: text("phone_hmac"),
    metadata: text("metadata"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    description: text("description"),
    email: text("email"),
    phone: text("phone"),
    nameFolded: text("name_folded"),
  },
  (table) => [
    unique().on(table.provider, table.externalId),
    index("identities_by_email").on(table.email).where(sql`email IS NOT NULL`),
    index("identities_name_to_fold").on(table.id).where(sql`name IS NOT NULL AND name_folded IS NULL`),
    check("identities_metadata_json", sql`"metadata" IS NULL OR json_valid("metadata")`),
  ],
)

export const identityLinks = sqliteTable(
  "identity_links",
  {
    identityId: integer("identity_id")
      .primaryKey()
      .references(() => identities.id),
    personId: integer("person_id")
      .notNull()
      .references(() => persons.id),
    method: text("method").notNull(),
    confidence: real("confidence").notNull(),
    createdAt: integer("created_at").notNull(),
    author: text("author").notNull(),
    source: text("source"),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [index("identity_links_by_person_id").on(table.personId)],
)

export const identityLinkEvents = sqliteTable(
  "identity_link_events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    identityId: integer("identity_id")
      .notNull()
      .references(() => identities.id),
    fromPersonId: integer("from_person_id").references(() => persons.id),
    toPersonId: integer("to_person_id")
      .notNull()
      .references(() => persons.id),
    method: text("method").notNull(),
    createdAt: integer("created_at").notNull(),
    author: text("author").notNull(),
  },
  (table) => [
    index("identity_link_events_by_identity_id").on(table.identityId),
    index("identity_link_events_by_from_person_id").on(table.fromPersonId),
    index("identity_link_events_by_to_person_id").on(table.toPersonId),
  ],
)

/** Each profile a person was seen with, a row when it differs from the one before; `identities` holds the latest. */
export const identityRevisions = sqliteTable(
  "identity_revisions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    identityId: integer("identity_id")
      .notNull()
      .references(() => identities.id),
    name: text("name"),
    username: text("username"),
    description: text("description"),
    marks: text("marks"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("identity_revisions_by_identity").on(table.identityId, table.createdAt),
    check("identity_revisions_marks_json", sql`"marks" IS NULL OR json_valid("marks")`),
  ],
)

export const accountIdentities = sqliteTable(
  "account_identities",
  {
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    identityId: integer("identity_id")
      .notNull()
      .references(() => identities.id),
    createdAt: integer("created_at").notNull(),
    /** Their one-to-one chat's newest message, as `refreshRecency` last worked it out: the contact order. */
    lastMessagedAt: integer("last_messaged_at"),
    updatedAt: integer("updated_at").notNull(),
    /** How much this sender's mail to the account looks like spam, a scam or a robot (memo's sender score). */
    mailScore: integer("mail_score"),
    /** JSON array of the signals behind `mail_score`, such as `brand_spoof`. */
    mailSignals: text("mail_signals"),
    mailScoredAt: integer("mail_scored_at"),
    /** 1 when search ranks this sender's mail lower: signs of fraud, not one of the owner's own. */
    mailDemoted: integer("mail_demoted"),
    /** 1 while in this account's address book: a tie to the owner. */
    addressBook: integer("address_book"),
  },
  (table) => [
    primaryKey({ columns: [table.accountId, table.identityId] }),
    index("account_identities_by_identity_id").on(table.identityId),
    index("account_identities_in_address_book").on(table.identityId).where(sql`address_book = 1`),
  ],
)

export const aliases = sqliteTable(
  "aliases",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    aliasableType: text("aliasable_type").notNull(),
    aliasableId: integer("aliasable_id").notNull(),
    accountId: integer("account_id").references(() => accounts.id),
    name: text("name").notNull(),
    nameFolded: text("name_folded").notNull(),
    display: integer("display").notNull().default(0),
    source: text("source").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("aliases_displayed")
      .on(table.aliasableType, table.aliasableId, sql`ifnull(${table.accountId}, 0)`)
      .where(sql`display = 1`),
    uniqueIndex("aliases_by_aliasable_type_aliasable_id_name_folded")
      .on(table.aliasableType, table.aliasableId, table.nameFolded)
      .where(sql`account_id IS NULL AND aliasable_type = 'project' OR account_id IS NULL AND aliasable_type = 'tag'`),
    index("aliases_by_aliasable_type_aliasable_id").on(table.aliasableType, table.aliasableId),
    index("aliases_by_account_id").on(table.accountId),
  ],
)

export const organizations = sqliteTable(
  "organizations",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    kind: text("kind").notNull(),
    name: text("name").notNull(),
    scope: text("scope").notNull().default("personal"),
    metadata: text("metadata"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  () => [check("organizations_metadata_json", sql`"metadata" IS NULL OR json_valid("metadata")`)],
)

/** An address as a record of its own: a `place` mention once confirmed, found again by its folded form. */
export const places = sqliteTable("places", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  address: text("address").notNull(),
  folded: text("folded").notNull().unique(),
  author: text("author").notNull(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
})

/** An identity an organization owns; apart from `identity_links`, so one identity can be someone's and an organization's. */
export const organizationIdentities = sqliteTable(
  "organization_identities",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    identityId: integer("identity_id")
      .notNull()
      .references(() => identities.id),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id),
    method: text("method").notNull(),
    author: text("author").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    unique().on(table.identityId, table.organizationId),
    index("organization_identities_by_organization_id").on(table.organizationId),
  ],
)

export const organizationMerges = sqliteTable(
  "organization_merges",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id),
    mergedId: integer("merged_id")
      .notNull()
      .references(() => organizations.id),
    method: text("method").notNull(),
    reason: text("reason").notNull(),
    evidence: text("evidence"),
    moved: text("moved").notNull(),
    author: text("author").notNull(),
    undoneAt: integer("undone_at"),
    undoneBy: text("undone_by"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    index("organization_merges_by_organization_id").on(table.organizationId),
    index("organization_merges_by_merged_id").on(table.mergedId),
    check("organization_merges_evidence_json", sql`"evidence" IS NULL OR json_valid("evidence")`),
    check("organization_merges_moved_json", sql`"moved" IS NULL OR json_valid("moved")`),
  ],
)

export const bots = sqliteTable(
  "bots",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    name: text("name").notNull().unique(),
    kind: text("kind").notNull(),
    description: text("description"),
    ownerPersonId: integer("owner_person_id").references(() => persons.id),
    model: text("model"),
    tokenDigest: text("token_digest"),
    lastSeenAt: integer("last_seen_at"),
    disabledAt: integer("disabled_at"),
    metadata: text("metadata"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    index("bots_by_owner_person_id").on(table.ownerPersonId),
    check("bots_metadata_json", sql`"metadata" IS NULL OR json_valid("metadata")`),
  ],
)

export { senderBotIdentities, senderBotMoves, senderBots } from "./schema/sender-bots.js"

export const chats = sqliteTable(
  "chats",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    externalId: text("external_id").notNull(),
    kind: text("kind").notNull(),
    title: text("title"),
    unreadCount: integer("unread_count"),
    lastMessageAt: integer("last_message_at"),
    participantsCount: integer("participants_count"),
    metadata: text("metadata"),
    updatedAt: integer("updated_at").notNull(),
    username: text("username"),
    /** `NULL` is unknown. Searchable does not follow from it: a chat left keeps its messages. */
    membershipState: text("membership_state"),
    searchable: integer("searchable").notNull().default(1),
    /** Kept by triggers, so a query can choose how a filter reaches the index. */
    messageCount: integer("message_count").notNull().default(0),
    /** When the owner asked `serve` to fetch its member list daily; `NULL` when not tracked. */
    membersTrackedAt: integer("members_tracked_at"),
    description: text("description"),
    detailsFetchedAt: integer("details_fetched_at"),
    createdAt: integer("created_at").notNull(),
    parentChatId: integer("parent_chat_id").references((): AnySQLiteColumn => chats.id),
    scope: text("scope"),
    muted: integer("muted"),
    mutedUntil: integer("muted_until"),
    archived: integer("archived"),
    markedUnread: integer("marked_unread"),
    unreadCountedAt: integer("unread_counted_at"),
    titleFolded: text("title_folded"),
  },
  (table) => [
    unique().on(table.accountId, table.externalId),
    index("chats_by_recency").on(table.accountId, desc(table.lastMessageAt)),
    index("chats_title_to_fold").on(table.id).where(sql`title IS NOT NULL AND title_folded IS NULL`),
    index("chats_by_parent_chat_id").on(table.parentChatId),
    check("chats_metadata_json", sql`"metadata" IS NULL OR json_valid("metadata")`),
  ],
)

/** Who is in a chat, as the account last saw it: a list replaces the chat's membership whole. */
export const chatMembers = sqliteTable(
  "chat_members",
  {
    chatId: integer("chat_id")
      .notNull()
      .references(() => chats.id),
    identityId: integer("identity_id")
      .notNull()
      .references(() => identities.id),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.chatId, table.identityId] }),
    index("chat_members_by_identity_id").on(table.identityId),
  ],
)

/**
 * One stay of a person in a group, from member lists read whole or in part. A return after leaving is a new
 * row. `left_at` is set only from a list read whole: a cut list says nothing about who is missing.
 */
export const memberStays = sqliteTable(
  "member_stays",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    chatId: integer("chat_id")
      .notNull()
      .references(() => chats.id),
    identityId: integer("identity_id")
      .notNull()
      .references(() => identities.id),
    firstSeenAt: integer("first_seen_at").notNull(),
    lastSeenAt: integer("last_seen_at").notNull(),
    joinedAt: integer("joined_at"),
    invitedByIdentityId: integer("invited_by_identity_id").references(() => identities.id),
    role: text("role"),
    leftAt: integer("left_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("member_stays_open").on(table.chatId, table.identityId).where(sql`left_at IS NULL`),
    index("member_stays_by_identity_id").on(table.identityId),
    index("member_stays_by_invited_by_identity_id").on(table.invitedByIdentityId),
  ],
)

export const memberCounts = sqliteTable(
  "member_counts",
  {
    chatId: integer("chat_id")
      .notNull()
      .references(() => chats.id),
    /** `YYYY-MM-DD`, UTC; a later read the same day replaces the row. */
    date: text("date").notNull(),
    reportedCount: integer("reported_count"),
    listedCount: integer("listed_count").notNull(),
    completeList: integer("complete_list").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.chatId, table.date] })],
)

export const messages = sqliteTable(
  "messages",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    chatId: integer("chat_id")
      .notNull()
      .references(() => chats.id),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    externalId: text("external_id").notNull(),
    threadExternalId: text("thread_external_id"),
    senderIdentityId: integer("sender_identity_id").references(() => identities.id),
    // Not a key: the channel a post came from is often not a chat this account is in, and a row for it
    // would appear in the chat list.
    senderChatExternalId: text("sender_chat_external_id"),
    senderName: text("sender_name"),
    sentAt: integer("sent_at").notNull(),
    editedAt: integer("edited_at"),
    deletedAt: integer("deleted_at"),
    text: text("text").notNull(),
    replyToExternalId: text("reply_to_external_id"),
    replyTo: text("reply_to"),
    forward: text("forward"),
    outgoing: integer("outgoing"),
    reactions: text("reactions"),
    metadata: text("metadata"),
    createdAt: integer("created_at").notNull(),
    source: text("source").notNull(),
    normalizedText: text("normalized_text"),
    normalizerVersion: integer("normalizer_version"),
    mentions: text("mentions"),
    updatedAt: integer("updated_at").notNull(),
    threadRootId: integer("thread_root_id").references((): AnySQLiteColumn => messages.id),
    starred: integer("starred"),
    delivery: integer("delivery"),
  },
  (table) => [
    unique().on(table.chatId, table.externalId),
    index("messages_by_time").on(table.chatId, desc(table.sentAt)),
    index("messages_starred_by_time").on(table.chatId, desc(table.sentAt)).where(sql`starred = 1`),
    index("messages_by_reply")
      .on(table.chatId, table.replyToExternalId)
      .where(sql`reply_to_external_id IS NOT NULL AND deleted_at IS NULL`),
    index("messages_by_account").on(table.accountId, table.externalId),
    // Empty once the backfill is done, so every open can ask "anything left?" without reading the table.
    index("messages_to_normalize").on(table.id).where(sql`normalized_text IS NULL AND deleted_at IS NULL`),
    index("messages_by_chat_id_thread_external_id")
      .on(table.chatId, table.threadExternalId)
      .where(sql`thread_root_id IS NULL AND thread_external_id IS NOT NULL`),
    index("messages_by_sender_identity_id_outgoing_chat_id").on(table.senderIdentityId, table.outgoing, table.chatId),
    index("messages_by_chat_id_outgoing_sender_identity_id").on(table.chatId, table.outgoing, table.senderIdentityId),
    index("messages_by_sent_at").on(table.sentAt),
    index("messages_by_id_scope").on(
      table.id,
      table.accountId,
      table.chatId,
      table.senderIdentityId,
      table.deletedAt,
      table.sentAt,
    ),
    index("messages_by_thread_root_id").on(table.threadRootId),
    check("messages_reply_to_json", sql`"reply_to" IS NULL OR json_valid("reply_to")`),
    check("messages_forward_json", sql`"forward" IS NULL OR json_valid("forward")`),
    check("messages_reactions_json", sql`"reactions" IS NULL OR json_valid("reactions")`),
    check("messages_metadata_json", sql`"metadata" IS NULL OR json_valid("metadata")`),
    check("messages_mentions_json", sql`"mentions" IS NULL OR json_valid("mentions")`),
  ],
)

export const messageRevisions = sqliteTable(
  "message_revisions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    messageId: integer("message_id")
      .notNull()
      .references(() => messages.id),
    text: text("text").notNull(),
    editedAt: integer("edited_at"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [index("message_revisions_by_message_id").on(table.messageId)],
)

/*
 * Conversations and the links they are built from are derived — rebuilt from `messages`, never the only copy
 * of anything — so every foreign key into them cascades.
 */

/** Each candidate for "the earlier message this one answers", and where it came from. */
export const messageLinks = sqliteTable(
  "message_links",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    /** The message's chat, kept here so a rebuild finds and drops an old build without reading `messages`. */
    chatId: integer("chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    messageId: integer("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    /** `NULL`: the source says this message starts a conversation. */
    parentId: integer("parent_id").references(() => messages.id, { onDelete: "cascade" }),
    source: text("source").notNull(),
    kind: text("kind").notNull(),
    confidence: real("confidence").notNull(),
    method: text("method").notNull(),
    version: text("version"),
    batch: text("batch"),
    /** The rebuild that wrote a provider or rule link; `NULL` for an agent's, which outlive rebuilds. */
    build: integer("build"),
    createdAt: integer("created_at").notNull(),
    staleAt: integer("stale_at"),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    // NULLs are distinct to a UNIQUE constraint: "starts a conversation" and agent links would repeat.
    uniqueIndex("message_links_unique").on(
      table.messageId,
      sql`ifnull(${table.parentId}, 0)`,
      table.source,
      table.kind,
      sql`ifnull(${table.build}, 0)`,
    ),
    index("message_links_by_build").on(table.chatId, table.build),
    index("message_links_by_parent_id").on(table.parentId),
  ],
)

export const messageCounterObservations = sqliteTable(
  "message_counter_observations",
  {
    messageId: integer("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    counter: text("counter").notNull(),
    value: real("value").notNull(),
    createdAt: integer("created_at").notNull(),
    source: text("source").notNull(),
  },
  (table) => [primaryKey({ columns: [table.messageId, table.counter] })],
)

/**
 * What a voice message said. Still keyed by chat and external id: a message can be heard before the store
 * holds it, and `message_id` is set once it does. Derived — it can be heard again.
 */
export const messageTranscripts = sqliteTable(
  "message_transcripts",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    messageId: integer("message_id").references(() => messages.id),
    chatId: integer("chat_id")
      .notNull()
      .references(() => chats.id),
    messageExternalId: text("message_external_id").notNull(),
    text: text("text").notNull(),
    source: text("source").notNull(),
    heardAt: integer("heard_at").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    unique().on(table.chatId, table.messageExternalId),
    index("message_transcripts_by_message_id").on(table.messageId),
  ],
)

/** Messages whose stems are stale. Triggers fill it, because SQL cannot stem; JS empties it. */
export const messageStemsPending = sqliteTable("message_stems_pending", {
  id: integer("id").primaryKey(),
})

/**
 * Each voter's newest vote in a poll, for a messenger that sends votes one by one instead of counting them. Keyed by
 * chat and external id: a vote can arrive before the poll's message is stored.
 */
export const pollVotes = sqliteTable(
  "poll_votes",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    chatId: integer("chat_id")
      .notNull()
      .references(() => chats.id),
    messageExternalId: text("message_external_id").notNull(),
    identityId: integer("identity_id")
      .notNull()
      .references(() => identities.id),
    answers: text("answers").notNull(),
    votedAt: integer("voted_at").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    unique().on(table.chatId, table.messageExternalId, table.identityId),
    index("poll_votes_by_identity_id").on(table.identityId),
    check("poll_votes_answers_json", sql`"answers" IS NULL OR json_valid("answers")`),
  ],
)

export { linkRevisions } from "./schema/link-revisions.js"

/**
 * One row per field a chat changed, written by a trigger on `chats` in the changing statement's transaction. No foreign
 * keys: an older build purges chats without knowing this table, and a trigger drops a purged chat's rows instead.
 */
export const chatRevisions = sqliteTable(
  "chat_revisions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    chatId: integer("chat_id").notNull(),
    accountId: integer("account_id").notNull(),
    field: text("field").notNull(),
    oldValue: text("old_value"),
    newValue: text("new_value"),
    source: text("source"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("chat_revisions_by_chat_id_created_at").on(table.chatId, table.createdAt),
    index("chat_revisions_by_account_id_old_value")
      .on(table.accountId, table.oldValue)
      .where(sql`field = 'external_id'`),
  ],
)

/** The source and time the `chat_revisions` trigger records, set by the store inside its write and gone by commit. */
export const chatRevisionSource = sqliteTable("chat_revision_source", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  source: text("source").notNull(),
  at: integer("at").notNull(),
})

/** Changes to who is in a chat, and to its title, for a messenger whose history is pushed to the store. */
export const chatEvents = sqliteTable(
  "chat_events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    chatId: integer("chat_id")
      .notNull()
      .references(() => chats.id),
    sourceId: text("source_id").notNull(),
    action: text("action").notNull(),
    actorIdentityId: integer("actor_identity_id").references(() => identities.id),
    title: text("title"),
    happenedAt: integer("happened_at").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    unique().on(table.chatId, table.sourceId),
    index("chat_events_by_chat_id_happened_at").on(table.chatId, table.happenedAt),
    index("chat_events_by_actor_identity_id").on(table.actorIdentityId),
  ],
)

export const chatEventPeople = sqliteTable(
  "chat_event_people",
  {
    chatEventId: integer("chat_event_id")
      .notNull()
      .references(() => chatEvents.id),
    identityId: integer("identity_id")
      .notNull()
      .references(() => identities.id),
  },
  (table) => [
    primaryKey({ columns: [table.chatEventId, table.identityId] }),
    index("chat_event_people_by_identity_id").on(table.identityId),
  ],
)

/**
 * Each person's newest reaction to a message, for a messenger that sends one person's change at a time; the store
 * derives `messages.reactions` from them. Keyed by chat and external id: a reaction can arrive before its message.
 */
export const messageReactions = sqliteTable(
  "message_reactions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    chatId: integer("chat_id")
      .notNull()
      .references(() => chats.id),
    messageExternalId: text("message_external_id").notNull(),
    identityId: integer("identity_id")
      .notNull()
      .references(() => identities.id),
    own: integer("own").notNull(),
    reaction: text("reaction"),
    reactedAt: integer("reacted_at").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    unique().on(table.chatId, table.messageExternalId, table.identityId),
    index("message_reactions_by_identity_id").on(table.identityId),
  ],
)

/** One read of a chat's member list. Retention reads presence at a checkpoint from these, not from stays. */
export const memberObservations = sqliteTable(
  "member_observations",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    chatId: integer("chat_id")
      .notNull()
      .references(() => chats.id),
    observedAt: integer("observed_at").notNull(),
    startedAt: integer("started_at"),
    complete: integer("complete").notNull(),
    reportedCount: integer("reported_count"),
    listedCount: integer("listed_count").notNull(),
    source: text("source").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [index("member_observations_by_chat_id_observed_at_id").on(table.chatId, table.observedAt, table.id)],
)

/** Who one member-list read saw. */
export const memberObservationMembers = sqliteTable(
  "member_observation_members",
  {
    memberObservationId: integer("member_observation_id")
      .notNull()
      .references(() => memberObservations.id),
    identityId: integer("identity_id")
      .notNull()
      .references(() => identities.id),
    memberStayId: integer("member_stay_id")
      .notNull()
      .references(() => memberStays.id),
  },
  (table) => [
    primaryKey({ columns: [table.memberObservationId, table.identityId] }),
    index("member_observation_members_by_member_stay_id").on(table.memberStayId),
    index("member_observation_members_by_identity_id").on(table.identityId),
  ],
)

export const emailThreads = sqliteTable(
  "email_threads",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    externalId: text("external_id").notNull(),
    subject: text("subject"),
    lastEmailAt: integer("last_email_at"),
    emailsCount: integer("emails_count").notNull().default(0),
    metadata: text("metadata"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
    subjectFolded: text("subject_folded"),
  },
  (table) => [
    unique().on(table.accountId, table.externalId),
    index("email_threads_subject_to_fold").on(table.id).where(sql`subject IS NOT NULL AND subject_folded IS NULL`),
    check("email_threads_metadata_json", sql`"metadata" IS NULL OR json_valid("metadata")`),
  ],
)

export const emails = sqliteTable(
  "emails",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    emailThreadId: integer("email_thread_id")
      .notNull()
      .references(() => emailThreads.id),
    externalId: text("external_id").notNull(),
    subject: text("subject"),
    fromIdentityId: integer("from_identity_id").references(() => identities.id),
    fromAddress: text("from_address"),
    fromName: text("from_name"),
    sentAt: integer("sent_at"),
    receivedAt: integer("received_at"),
    inReplyTo: text("in_reply_to"),
    references: text("references"),
    bodyText: text("body_text"),
    bodyHtml: text("body_html"),
    snippet: text("snippet"),
    outgoing: integer("outgoing"),
    read: integer("read"),
    flagged: integer("flagged"),
    draft: integer("draft"),
    size: integer("size"),
    headers: text("headers"),
    metadata: text("metadata"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
    // No constraint: older stores add the column without a rebuild; removing a rule clears it.
    mailRuleId: integer("mail_rule_id"),
    mailType: text("mail_type"),
    reach: text("reach"),
    typeSignal: text("type_signal"),
    sortChecked: integer("sort_checked"),
  },
  (table) => [
    unique().on(table.accountId, table.externalId),
    index("emails_by_time").on(table.accountId, desc(table.sentAt)),
    index("emails_by_sent_or_received").on(sql`coalesce(sent_at, received_at)`),
    index("emails_by_id_scope").on(
      table.id,
      table.accountId,
      table.emailThreadId,
      table.fromIdentityId,
      table.deletedAt,
    ),
    index("emails_by_mail_rule_id").on(table.mailRuleId).where(sql`mail_rule_id IS NOT NULL`),
    index("emails_by_mail_type").on(table.mailType),
    index("emails_type_to_work_out").on(table.id).where(sql`mail_type IS NULL`),
    index("emails_sort_to_check").on(table.id).where(sql`mail_type IS NOT NULL AND sort_checked IS NULL`),
    index("emails_by_list_id").on(
      sql`coalesce(json_extract(headers, '$."list-id"'), json_extract(metadata, '$.listId'))`,
    ),
    index("emails_by_email_thread_id").on(table.emailThreadId),
    index("emails_by_from_identity_id").on(table.fromIdentityId),
    check("emails_references_json", sql`"references" IS NULL OR json_valid("references")`),
    check("emails_headers_json", sql`"headers" IS NULL OR json_valid("headers")`),
    check("emails_metadata_json", sql`"metadata" IS NULL OR json_valid("metadata")`),
  ],
)

export const mailRules = sqliteTable(
  "mail_rules",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    conditions: text("conditions").notNull(),
    actions: text("actions").notNull(),
    protected: integer("protected").notNull().default(0),
    source: text("source").notNull(),
    reason: text("reason"),
    decidedAt: integer("decided_at").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    unique().on(table.accountId, table.conditions),
    check("mail_rules_conditions_json", sql`"conditions" IS NULL OR json_valid("conditions")`),
    check("mail_rules_actions_json", sql`"actions" IS NULL OR json_valid("actions")`),
  ],
)

export { mailSortEffects, mailSortRules } from "./schema/mail-sorting.js"

export const emailRecipients = sqliteTable(
  "email_recipients",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    emailId: integer("email_id")
      .notNull()
      .references(() => emails.id),
    identityId: integer("identity_id").references(() => identities.id),
    address: text("address").notNull(),
    name: text("name"),
    role: text("role").notNull(),
    position: integer("position").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    index("email_recipients_by_email_id").on(table.emailId),
    index("email_recipients_by_identity_id").on(table.identityId),
  ],
)

export const mailboxes = sqliteTable(
  "mailboxes",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    externalId: text("external_id").notNull(),
    name: text("name").notNull(),
    kind: text("kind"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    nameFolded: text("name_folded"),
  },
  (table) => [
    unique().on(table.accountId, table.externalId),
    index("mailboxes_by_name_folded").on(table.nameFolded),
    index("mailboxes_name_to_fold").on(table.id).where(sql`name_folded IS NULL`),
  ],
)

export const emailMailboxes = sqliteTable(
  "email_mailboxes",
  {
    emailId: integer("email_id")
      .notNull()
      .references(() => emails.id),
    mailboxId: integer("mailbox_id")
      .notNull()
      .references(() => mailboxes.id),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.emailId, table.mailboxId] }),
    index("email_mailboxes_by_mailbox_id").on(table.mailboxId),
  ],
)

export const emailLocations = sqliteTable(
  "email_locations",
  {
    mailboxId: integer("mailbox_id")
      .notNull()
      .references(() => mailboxes.id),
    uidvalidity: text("uidvalidity").notNull(),
    uid: integer("uid").notNull(),
    emailId: integer("email_id")
      .notNull()
      .references(() => emails.id),
  },
  (table) => [
    primaryKey({ columns: [table.mailboxId, table.uidvalidity, table.uid] }),
    index("email_locations_by_email_id").on(table.emailId),
  ],
)

export const emailIndexPending = sqliteTable(
  "email_index_pending",
  {
    id: integer("id").notNull(),
    indexableType: text("indexable_type").notNull(),
  },
  (table) => [primaryKey({ columns: [table.indexableType, table.id] })],
)

export const attachments = sqliteTable(
  "attachments",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    attachableType: text("attachable_type").notNull(),
    attachableId: integer("attachable_id").notNull(),
    position: integer("position").notNull(),
    kind: text("kind").notNull(),
    mime: text("mime"),
    name: text("name"),
    title: text("title"),
    url: text("url"),
    size: integer("size"),
    width: integer("width"),
    height: integer("height"),
    duration: real("duration"),
    providerRef: text("provider_ref"),
    localPath: text("local_path"),
    text: text("text"),
    normalizedText: text("normalized_text"),
    extraction: text("extraction"),
    extractor: text("extractor"),
    extractionError: text("extraction_error"),
    contentSha256: text("content_sha256"),
    extractedAt: integer("extracted_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    /** `fold(name)`, `fold(local_path)`: SQLite's lower() folds ASCII only, so filters compare these. */
    nameFolded: text("name_folded"),
    localPathFolded: text("local_path_folded"),
    contact: text("contact"),
  },
  (table) => [
    unique().on(table.attachableType, table.attachableId, table.position),
    index("attachments_by_name_folded").on(table.nameFolded),
    index("attachments_local_path_to_fold")
      .on(table.id)
      .where(sql`local_path IS NOT NULL AND local_path_folded IS NULL`),
    check("attachments_provider_ref_json", sql`"provider_ref" IS NULL OR json_valid("provider_ref")`),
    check("attachments_contact_json", sql`"contact" IS NULL OR json_valid("contact")`),
  ],
)

export const transcriptIndexPending = sqliteTable(
  "transcript_index_pending",
  {
    id: integer("id").notNull(),
    indexableType: text("indexable_type").notNull(),
  },
  (table) => [primaryKey({ columns: [table.indexableType, table.id] })],
)

export { documentAnnotationTransfers } from "./schema/document-transfers.js"

export const documents = sqliteTable(
  "documents",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    externalId: text("external_id").notNull(),
    kind: text("kind").notNull(),
    title: text("title"),
    location: text("location"),
    fileName: text("file_name"),
    extension: text("extension"),
    url: text("url"),
    storage: text("storage"),
    localPath: text("local_path"),
    mime: text("mime"),
    size: integer("size"),
    contentHash: text("content_hash"),
    frontMatter: text("front_matter"),
    body: text("body"),
    normalizedText: text("normalized_text"),
    extraction: text("extraction"),
    extractionError: text("extraction_error"),
    language: text("language"),
    revision: integer("revision").notNull().default(1),
    exportPath: text("export_path"),
    externalCreatedAt: integer("external_created_at"),
    externalUpdatedAt: integer("external_updated_at"),
    metadata: text("metadata"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
    pinnedFileId: integer("pinned_file_id"),
    removal: text("removal"),
  },
  (table) => [
    unique().on(table.accountId, table.externalId),
    check("documents_front_matter_json", sql`"front_matter" IS NULL OR json_valid("front_matter")`),
    check("documents_metadata_json", sql`"metadata" IS NULL OR json_valid("metadata")`),
  ],
)

export const files = sqliteTable(
  "files",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    externalId: text("external_id").notNull(),
    kind: text("kind").notNull(),
    name: text("name").notNull(),
    path: text("path").notNull(),
    pathFolded: text("path_folded"),
    parentId: integer("parent_id").references((): AnySQLiteColumn => files.id),
    documentId: integer("document_id").references(() => documents.id),
    mime: text("mime"),
    size: integer("size"),
    contentHash: text("content_hash"),
    url: text("url"),
    externalCreatedAt: integer("external_created_at"),
    externalUpdatedAt: integer("external_updated_at"),
    metadata: text("metadata"),
    seenAt: integer("seen_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (table) => [
    unique().on(table.accountId, table.externalId),
    index("files_by_account_id_path_folded").on(table.accountId, table.pathFolded),
    index("files_path_to_fold").on(table.id).where(sql`path_folded IS NULL`),
    index("files_by_parent_id").on(table.parentId),
    index("files_by_document_id").on(table.documentId),
    check("files_metadata_json", sql`"metadata" IS NULL OR json_valid("metadata")`),
  ],
)

export const documentRevisions = sqliteTable(
  "document_revisions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    documentId: integer("document_id")
      .notNull()
      .references(() => documents.id),
    body: text("body").notNull(),
    revision: integer("revision").notNull(),
    createdAt: integer("created_at").notNull(),
    title: text("title"),
    frontMatter: text("front_matter"),
    reason: text("reason"),
  },
  (table) => [
    index("document_revisions_by_document_id").on(table.documentId),
    check("document_revisions_front_matter_json", sql`"front_matter" IS NULL OR json_valid("front_matter")`),
  ],
)

export { documentChanges } from "./schema/document-changes.js"
export { documentIndexPending } from "./schema/document-index-pending.js"

export const notes = sqliteTable(
  "notes",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    notableType: text("notable_type").notNull(),
    notableId: integer("notable_id").notNull(),
    title: text("title"),
    body: text("body").notNull(),
    authorType: text("author_type"),
    authorId: integer("author_id"),
    revision: integer("revision").notNull().default(1),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (table) => [
    index("notes_by_notable_type_notable_id").on(table.notableType, table.notableId),
    index("notes_by_author_type_author_id").on(table.authorType, table.authorId),
    check("notes_author_pair", sql`("author_type" IS NULL) = ("author_id" IS NULL)`),
  ],
)

export const noteRevisions = sqliteTable(
  "note_revisions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    noteId: integer("note_id")
      .notNull()
      .references(() => notes.id),
    body: text("body").notNull(),
    revision: integer("revision").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [index("note_revisions_by_note_id").on(table.noteId)],
)

export const noteIndexPending = sqliteTable(
  "note_index_pending",
  {
    id: integer("id").notNull(),
    indexableType: text("indexable_type").notNull(),
  },
  (table) => [primaryKey({ columns: [table.indexableType, table.id] })],
)

export const memories = sqliteTable(
  "memories",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    kind: text("kind").notNull(),
    body: text("body").notNull(),
    subjectType: text("subject_type"),
    subjectId: integer("subject_id"),
    authorType: text("author_type").notNull(),
    authorId: integer("author_id").notNull(),
    model: text("model"),
    confidence: real("confidence"),
    status: text("status").notNull(),
    lastVerifiedAt: integer("last_verified_at"),
    supersedesId: integer("supersedes_id").references((): AnySQLiteColumn => memories.id),
    scope: text("scope").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
    projectId: integer("project_id").references(() => projects.id),
  },
  (table) => [
    index("memories_by_subject_type_subject_id").on(table.subjectType, table.subjectId),
    index("memories_by_author_type_author_id").on(table.authorType, table.authorId),
    index("memories_by_supersedes_id").on(table.supersedesId),
    index("memories_by_project_id").on(table.projectId),
    check("memories_subject_pair", sql`("subject_type" IS NULL) = ("subject_id" IS NULL)`),
  ],
)

export const memoryIndexPending = sqliteTable(
  "memory_index_pending",
  {
    id: integer("id").notNull(),
    indexableType: text("indexable_type").notNull(),
  },
  (table) => [primaryKey({ columns: [table.indexableType, table.id] })],
)

export const calendars = sqliteTable(
  "calendars",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    externalId: text("external_id").notNull(),
    title: text("title"),
    timezone: text("timezone"),
    accessRole: text("access_role"),
    primaryCalendar: integer("primary_calendar").notNull(),
    synced: integer("synced").notNull(),
    seenAt: integer("seen_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (table) => [unique().on(table.accountId, table.externalId)],
)

export const calendarEntries = sqliteTable(
  "calendar_entries",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    calendarId: integer("calendar_id")
      .notNull()
      .references(() => calendars.id),
    kind: text("kind").notNull(),
    seriesEntryId: integer("series_entry_id").references((): AnySQLiteColumn => calendarEntries.id),
    eventId: integer("event_id").references(() => events.id),
    eventSeriesId: integer("event_series_id").references(() => eventSeries.id),
    externalId: text("external_id").notNull(),
    icalUid: text("ical_uid"),
    originalStartsAt: integer("original_starts_at"),
    exception: integer("exception").notNull(),
    status: text("status").notNull(),
    title: text("title"),
    description: text("description"),
    location: text("location"),
    startsAt: integer("starts_at"),
    endsAt: integer("ends_at"),
    allDay: integer("all_day").notNull(),
    startDate: text("start_date"),
    endDate: text("end_date"),
    timezone: text("timezone"),
    recurrence: text("recurrence"),
    recurrenceEndsAt: integer("recurrence_ends_at"),
    eventType: text("event_type"),
    transparency: text("transparency"),
    visibility: text("visibility"),
    ownResponse: text("own_response"),
    organizerIdentityId: integer("organizer_identity_id").references(() => identities.id),
    joinUrl: text("join_url"),
    joinKey: text("join_key"),
    conference: text("conference"),
    url: text("url"),
    sequence: integer("sequence"),
    etag: text("etag"),
    externalUpdatedAt: integer("external_updated_at"),
    metadata: text("metadata"),
    seenAt: integer("seen_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
    seriesExternalId: text("series_external_id"),
  },
  (table) => [
    unique().on(table.calendarId, table.externalId),
    unique().on(table.seriesEntryId, table.originalStartsAt),
    index("calendar_entries_by_calendar_id_starts_at").on(table.calendarId, table.startsAt),
    index("calendar_entries_by_ical_uid").on(table.icalUid).where(sql`ical_uid IS NOT NULL`),
    index("calendar_entries_by_join_key").on(table.joinKey).where(sql`join_key IS NOT NULL`),
    index("calendar_entries_by_calendar_id_series_external_id")
      .on(table.calendarId, table.seriesExternalId)
      .where(sql`series_external_id IS NOT NULL`),
    index("calendar_entries_by_event_id").on(table.eventId),
    index("calendar_entries_by_event_series_id").on(table.eventSeriesId),
    index("calendar_entries_by_event_type_event_id").on(table.eventType, table.eventId),
    index("calendar_entries_by_organizer_identity_id").on(table.organizerIdentityId),
    check("calendar_entries_recurrence_json", sql`"recurrence" IS NULL OR json_valid("recurrence")`),
    check("calendar_entries_metadata_json", sql`"metadata" IS NULL OR json_valid("metadata")`),
  ],
)

export const calendarEntryRevisions = sqliteTable(
  "calendar_entry_revisions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    entryId: integer("entry_id")
      .notNull()
      .references(() => calendarEntries.id),
    title: text("title"),
    startsAt: integer("starts_at"),
    endsAt: integer("ends_at"),
    location: text("location"),
    status: text("status"),
    recurrence: text("recurrence"),
    recurrenceEndsAt: integer("recurrence_ends_at"),
    externalUpdatedAt: integer("external_updated_at"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [index("calendar_entry_revisions_by_entry_id_created_at").on(table.entryId, table.createdAt)],
)

export const calendarEntryParticipants = sqliteTable(
  "calendar_entry_participants",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    entryId: integer("entry_id")
      .notNull()
      .references(() => calendarEntries.id),
    identityId: integer("identity_id").references(() => identities.id),
    email: text("email").notNull(),
    name: text("name"),
    response: text("response"),
    optional: integer("optional").notNull(),
    organizer: integer("organizer").notNull(),
    self: integer("self").notNull(),
    resource: integer("resource").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    unique().on(table.entryId, table.email),
    index("calendar_entry_participants_by_identity_id").on(table.identityId),
  ],
)

export const eventIndexPending = sqliteTable(
  "event_index_pending",
  {
    id: integer("id").notNull(),
    indexableType: text("indexable_type").notNull(),
  },
  (table) => [primaryKey({ columns: [table.indexableType, table.id] })],
)

export const eventSeries = sqliteTable("event_series", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title"),
  recurrence: text("recurrence"),
  origin: text("origin").notNull(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
})

export const events = sqliteTable(
  "events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    eventSeriesId: integer("event_series_id").references(() => eventSeries.id),
    title: text("title"),
    description: text("description"),
    location: text("location"),
    startsAt: integer("starts_at"),
    endsAt: integer("ends_at"),
    timezone: text("timezone"),
    origin: text("origin").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
    status: text("status"),
    allDay: integer("all_day"),
    sourceDeletedAt: integer("source_deleted_at"),
  },
  (table) => [index("events_by_time").on(table.startsAt), index("events_by_event_series_id").on(table.eventSeriesId)],
)

export const meetingSeries = sqliteTable(
  "meeting_series",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    externalId: text("external_id").notNull(),
    eventSeriesId: integer("event_series_id").references(() => eventSeries.id),
    title: text("title"),
    description: text("description"),
    kind: text("kind"),
    recurrence: text("recurrence"),
    hostIdentityId: integer("host_identity_id").references(() => identities.id),
    joinUrl: text("join_url"),
    metadata: text("metadata"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (table) => [
    unique().on(table.accountId, table.externalId),
    index("meeting_series_by_event_series_id").on(table.eventSeriesId),
    index("meeting_series_by_host_identity_id").on(table.hostIdentityId),
    check("meeting_series_recurrence_json", sql`"recurrence" IS NULL OR json_valid("recurrence")`),
    check("meeting_series_metadata_json", sql`"metadata" IS NULL OR json_valid("metadata")`),
  ],
)

export const meetings = sqliteTable(
  "meetings",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    meetingSeriesId: integer("meeting_series_id").references(() => meetingSeries.id),
    eventId: integer("event_id").references(() => events.id),
    externalId: text("external_id").notNull(),
    title: text("title"),
    description: text("description"),
    location: text("location"),
    joinUrl: text("join_url"),
    startedAt: integer("started_at"),
    endedAt: integer("ended_at"),
    durationMs: integer("duration_ms"),
    timezone: text("timezone"),
    hostIdentityId: integer("host_identity_id").references(() => identities.id),
    participantsCount: integer("participants_count"),
    metadata: text("metadata"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
    titleFolded: text("title_folded"),
    joinKey: text("join_key"),
    direction: text("direction"),
    clientPhone: text("client_phone"),
  },
  (table) => [
    unique().on(table.accountId, table.externalId),
    index("meetings_by_join_key").on(table.joinKey).where(sql`join_key IS NOT NULL`),
    index("meetings_join_key_to_fill").on(table.id).where(sql`join_url IS NOT NULL AND join_key IS NULL`),
    index("meetings_by_time").on(table.accountId, desc(table.startedAt)),
    index("meetings_by_account_id_title_folded").on(table.accountId, table.titleFolded),
    index("meetings_title_to_fold").on(table.id).where(sql`title IS NOT NULL AND title_folded IS NULL`),
    index("meetings_by_meeting_series_id").on(table.meetingSeriesId),
    index("meetings_by_event_id").on(table.eventId),
    index("meetings_by_host_identity_id").on(table.hostIdentityId),
    check("meetings_metadata_json", sql`"metadata" IS NULL OR json_valid("metadata")`),
  ],
)

export const meetingParticipants = sqliteTable(
  "meeting_participants",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    meetingId: integer("meeting_id")
      .notNull()
      .references(() => meetings.id),
    identityId: integer("identity_id")
      .notNull()
      .references(() => identities.id),
    displayName: text("display_name"),
    email: text("email"),
    role: text("role"),
    joinedAt: integer("joined_at"),
    leftAt: integer("left_at"),
    durationMs: integer("duration_ms"),
    sessions: text("sessions"),
    externalId: text("external_id"),
    metadata: text("metadata"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    unique().on(table.meetingId, table.identityId),
    index("meeting_participants_by_identity_id").on(table.identityId),
    check("meeting_participants_sessions_json", sql`"sessions" IS NULL OR json_valid("sessions")`),
    check("meeting_participants_metadata_json", sql`"metadata" IS NULL OR json_valid("metadata")`),
  ],
)

export const meetingTranscripts = sqliteTable(
  "meeting_transcripts",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    meetingId: integer("meeting_id")
      .notNull()
      .references(() => meetings.id),
    source: text("source").notNull(),
    format: text("format"),
    language: text("language"),
    contentHash: text("content_hash"),
    externalCreatedAt: integer("external_created_at"),
    supersededAt: integer("superseded_at"),
    metadata: text("metadata"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (table) => [
    index("meeting_transcripts_by_meeting_id").on(table.meetingId),
    check("meeting_transcripts_metadata_json", sql`"metadata" IS NULL OR json_valid("metadata")`),
  ],
)

export const meetingTranscriptRows = sqliteTable(
  "meeting_transcript_rows",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    meetingTranscriptId: integer("meeting_transcript_id")
      .notNull()
      .references(() => meetingTranscripts.id),
    position: integer("position").notNull(),
    startMs: integer("start_ms").notNull(),
    endMs: integer("end_ms").notNull(),
    speakerParticipantId: integer("speaker_participant_id").references(() => meetingParticipants.id),
    speakerName: text("speaker_name"),
    text: text("text").notNull(),
    normalizedText: text("normalized_text"),
    metadata: text("metadata"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    unique().on(table.meetingTranscriptId, table.position),
    index("meeting_transcript_rows_by_speaker_participant_id").on(table.speakerParticipantId),
    check("meeting_transcript_rows_metadata_json", sql`"metadata" IS NULL OR json_valid("metadata")`),
  ],
)

export const meetingChatMessages = sqliteTable(
  "meeting_chat_messages",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    meetingId: integer("meeting_id")
      .notNull()
      .references(() => meetings.id),
    externalId: text("external_id"),
    sentAt: integer("sent_at").notNull(),
    senderParticipantId: integer("sender_participant_id").references(() => meetingParticipants.id),
    senderName: text("sender_name"),
    recipient: text("recipient"),
    text: text("text").notNull(),
    normalizedText: text("normalized_text"),
    metadata: text("metadata"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("meeting_chat_messages_by_meeting_id_external_id")
      .on(table.meetingId, table.externalId)
      .where(sql`external_id IS NOT NULL`),
    index("meeting_chat_messages_by_meeting_id").on(table.meetingId),
    index("meeting_chat_messages_by_sender_participant_id").on(table.senderParticipantId),
    check("meeting_chat_messages_metadata_json", sql`"metadata" IS NULL OR json_valid("metadata")`),
  ],
)

export const meetingSummaries = sqliteTable(
  "meeting_summaries",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    meetingId: integer("meeting_id")
      .notNull()
      .references(() => meetings.id),
    source: text("source").notNull(),
    title: text("title"),
    overview: text("overview"),
    sections: text("sections"),
    nextSteps: text("next_steps"),
    content: text("content"),
    docUrl: text("doc_url"),
    externalCreatedAt: integer("external_created_at"),
    externalUpdatedAt: integer("external_updated_at"),
    metadata: text("metadata"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    unique().on(table.meetingId, table.source),
    check("meeting_summaries_sections_json", sql`"sections" IS NULL OR json_valid("sections")`),
    check("meeting_summaries_next_steps_json", sql`"next_steps" IS NULL OR json_valid("next_steps")`),
    check("meeting_summaries_metadata_json", sql`"metadata" IS NULL OR json_valid("metadata")`),
  ],
)

export { recordingOutcomes, recordingRules } from "./schema/recordings.js"
/** Keyed by type and id: transcript rows, chat messages and summaries share the queue, and their ids overlap. */
export const meetingIndexPending = sqliteTable(
  "meeting_index_pending",
  {
    id: integer("id").notNull(),
    indexableType: text("indexable_type").notNull(),
  },
  (table) => [primaryKey({ columns: [table.indexableType, table.id] })],
)

export const reminders = sqliteTable(
  "reminders",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    taskId: integer("task_id")
      .notNull()
      .references(() => tasks.id),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    dueAt: integer("due_at").notNull(),
    timezone: text("timezone").notNull(),
    state: text("state").notNull(),
    revision: integer("revision").notNull().default(1),
    leaseUntil: integer("lease_until"),
    receipt: text("receipt"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    index("reminders_due").on(table.accountId, table.state, table.dueAt),
    index("reminders_by_task_id").on(table.taskId),
  ],
)

export const projects = sqliteTable(
  "projects",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    key: text("key").notNull().unique(),
    name: text("name").notNull(),
    description: text("description"),
    type: text("type").notNull(),
    organizationId: integer("organization_id").references(() => organizations.id),
    accountId: integer("account_id").references(() => accounts.id),
    scope: text("scope").notNull().default("personal"),
    ownerType: text("owner_type"),
    ownerId: integer("owner_id"),
    tasksCount: integer("tasks_count").notNull().default(0),
    status: text("status"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
    nameFolded: text("name_folded"),
  },
  (table) => [
    index("projects_by_name_folded").on(table.nameFolded),
    index("projects_name_to_fold").on(table.id).where(sql`name_folded IS NULL`),
    index("projects_by_organization_id").on(table.organizationId),
    index("projects_by_account_id").on(table.accountId),
    index("projects_by_owner_type_owner_id").on(table.ownerType, table.ownerId),
    check("projects_owner_pair", sql`("owner_type" IS NULL) = ("owner_id" IS NULL)`),
  ],
)

export const tasks = sqliteTable(
  "tasks",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id),
    number: integer("number").notNull(),
    key: text("key").notNull().unique(),
    title: text("title").notNull(),
    description: text("description"),
    type: text("type").notNull(),
    status: text("status").notNull(),
    priority: integer("priority"),
    parentId: integer("parent_id").references((): AnySQLiteColumn => tasks.id),
    dueAt: integer("due_at"),
    startedAt: integer("started_at"),
    closedAt: integer("closed_at"),
    closedByType: text("closed_by_type"),
    closedById: integer("closed_by_id"),
    closeReason: text("close_reason"),
    authorType: text("author_type").notNull(),
    authorId: integer("author_id").notNull(),
    source: text("source").notNull(),
    packageId: text("package_id").unique(),
    sourceLocator: text("source_locator"),
    sourceKind: text("source_kind"),
    sourceGroup: text("source_group"),
    resolution: text("resolution"),
    verdict: text("verdict"),
    metadata: text("metadata"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
    nextCheckAt: integer("next_check_at"),
    /** `fold(title)`, `fold(close_reason)`: SQLite's lower() folds ASCII only, so filters compare these. */
    titleFolded: text("title_folded"),
    closeReasonFolded: text("close_reason_folded"),
    category: text("category"),
    claimedBy: text("claimed_by"),
    claimedUntil: integer("claimed_until"),
    closeCertainty: real("close_certainty"),
    closeSuggestedAs: text("close_suggested_as"),
    closeSuggestedByType: text("close_suggested_by_type"),
    closeSuggestedById: integer("close_suggested_by_id"),
    closeSuggestedCertainty: real("close_suggested_certainty"),
    closeSuggestedReason: text("close_suggested_reason"),
    closeSuggestedAt: integer("close_suggested_at"),
    priorityScore: real("priority_score"),
    agent: text("agent"),
    revision: integer("revision").notNull().default(1),
    provider: text("provider"),
    externalId: text("external_id"),
    sourceUrl: text("source_url"),
  },
  (table) => [
    unique().on(table.projectId, table.number),
    index("tasks_by_title_folded").on(table.titleFolded),
    // Empty once every copy is filled, so each open asks "anything left?" without reading the table; a copy with
    // an index of its own (title_folded, name_folded) needs none.
    index("tasks_close_reason_to_fold")
      .on(table.id)
      .where(sql`close_reason IS NOT NULL AND close_reason_folded IS NULL`),
    index("tasks_by_status").on(table.projectId, table.status, table.dueAt),
    index("tasks_by_project_id_status_next_check_at").on(table.projectId, table.status, table.nextCheckAt),
    index("tasks_by_project_id_source_locator").on(table.projectId, table.sourceLocator),
    index("tasks_by_source_group").on(table.sourceGroup),
    index("tasks_by_provider_external_id").on(table.provider, table.externalId).where(sql`external_id IS NOT NULL`),
    index("tasks_by_parent_id").on(table.parentId),
    index("tasks_by_closed_by_type_closed_by_id").on(table.closedByType, table.closedById),
    index("tasks_by_author_type_author_id").on(table.authorType, table.authorId),
    index("tasks_by_close_suggested_by_type_close_suggested_by_id").on(
      table.closeSuggestedByType,
      table.closeSuggestedById,
    ),
    check("tasks_metadata_json", sql`"metadata" IS NULL OR json_valid("metadata")`),
    check("tasks_closed_by_pair", sql`("closed_by_type" IS NULL) = ("closed_by_id" IS NULL)`),
    check(
      "tasks_close_suggested_by_pair",
      sql`("close_suggested_by_type" IS NULL) = ("close_suggested_by_id" IS NULL)`,
    ),
  ],
)

export const taskKeyCounters = sqliteTable("task_key_counters", {
  prefix: text("prefix").primaryKey(),
  tasksCount: integer("tasks_count").notNull(),
})

export const taskAssignments = sqliteTable(
  "task_assignments",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    taskId: integer("task_id")
      .notNull()
      .references(() => tasks.id),
    assigneeType: text("assignee_type").notNull(),
    assigneeId: integer("assignee_id").notNull(),
    role: text("role").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    unique().on(table.taskId, table.assigneeType, table.assigneeId, table.role),
    index("task_assignments_by_assignee_type_assignee_id").on(table.assigneeType, table.assigneeId),
  ],
)

export const taskEvents = sqliteTable(
  "task_events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    taskId: integer("task_id")
      .notNull()
      .references(() => tasks.id),
    actorType: text("actor_type"),
    actorId: integer("actor_id"),
    kind: text("kind").notNull(),
    changes: text("changes"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("task_events_by_task_id").on(table.taskId),
    index("task_events_by_actor_type_actor_id").on(table.actorType, table.actorId),
    check("task_events_changes_json", sql`"changes" IS NULL OR json_valid("changes")`),
    check("task_events_actor_pair", sql`("actor_type" IS NULL) = ("actor_id" IS NULL)`),
  ],
)

export const taskPairs = sqliteTable(
  "task_pairs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    taskId: integer("task_id").references(() => tasks.id),
    sourceLocator: text("source_locator"),
    otherId: integer("other_id")
      .notNull()
      .references(() => tasks.id),
    score: integer("score").notNull(),
    band: text("band").notNull(),
    levels: text("levels").notNull(),
    reasons: text("reasons").notNull(),
    decision: text("decision").notNull(),
    decidedByType: text("decided_by_type"),
    decidedById: integer("decided_by_id"),
    decidedAt: integer("decided_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    unique().on(table.taskId, table.otherId),
    index("task_pairs_by_decision_created_at").on(table.decision, table.createdAt),
    index("task_pairs_by_other_id").on(table.otherId),
    index("task_pairs_by_decided_by_type_decided_by_id").on(table.decidedByType, table.decidedById),
    check("task_pairs_levels_json", sql`"levels" IS NULL OR json_valid("levels")`),
    check("task_pairs_reasons_json", sql`"reasons" IS NULL OR json_valid("reasons")`),
    check("task_pairs_decided_by_pair", sql`("decided_by_type" IS NULL) = ("decided_by_id" IS NULL)`),
  ],
)

export const taskIndexPending = sqliteTable(
  "task_index_pending",
  {
    id: integer("id").notNull(),
    indexableType: text("indexable_type").notNull(),
  },
  (table) => [primaryKey({ columns: [table.indexableType, table.id] })],
)

export const decisions = sqliteTable(
  "decisions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: integer("project_id").references(() => projects.id),
    statement: text("statement").notNull(),
    status: text("status").notNull(),
    decidedAt: integer("decided_at"),
    supersedesId: integer("supersedes_id").references((): AnySQLiteColumn => decisions.id),
    confirmedByType: text("confirmed_by_type"),
    confirmedById: integer("confirmed_by_id"),
    source: text("source").notNull(),
    metadata: text("metadata"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (table) => [
    index("decisions_by_project_id").on(table.projectId),
    index("decisions_by_supersedes_id").on(table.supersedesId),
    index("decisions_by_confirmed_by_type_confirmed_by_id").on(table.confirmedByType, table.confirmedById),
    check("decisions_metadata_json", sql`"metadata" IS NULL OR json_valid("metadata")`),
    check("decisions_confirmed_by_pair", sql`("confirmed_by_type" IS NULL) = ("confirmed_by_id" IS NULL)`),
  ],
)

export const facts = sqliteTable(
  "facts",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    type: text("type").notNull(),
    statement: text("statement").notNull(),
    status: text("status").notNull(),
    projectId: integer("project_id").references(() => projects.id),
    subjectType: text("subject_type"),
    subjectId: integer("subject_id"),
    occurredAt: integer("occurred_at"),
    supersedesId: integer("supersedes_id").references((): AnySQLiteColumn => facts.id),
    authorType: text("author_type").notNull(),
    authorId: integer("author_id").notNull(),
    model: text("model"),
    confirmedByType: text("confirmed_by_type"),
    confirmedById: integer("confirmed_by_id"),
    scope: text("scope"),
    source: text("source").notNull(),
    metadata: text("metadata"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (table) => [
    index("facts_by_project_id").on(table.projectId),
    index("facts_by_subject_type_subject_id").on(table.subjectType, table.subjectId),
    index("facts_by_supersedes_id").on(table.supersedesId),
    index("facts_by_author_type_author_id").on(table.authorType, table.authorId),
    index("facts_by_confirmed_by_type_confirmed_by_id").on(table.confirmedByType, table.confirmedById),
    check("facts_metadata_json", sql`"metadata" IS NULL OR json_valid("metadata")`),
    check("facts_subject_pair", sql`("subject_type" IS NULL) = ("subject_id" IS NULL)`),
    check("facts_confirmed_by_pair", sql`("confirmed_by_type" IS NULL) = ("confirmed_by_id" IS NULL)`),
  ],
)

/** One row per removed fact: that it was removed, by whom, when and why; never its text or value. */
export const factRemovals = sqliteTable(
  "fact_removals",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    factId: integer("fact_id").notNull(),
    subject: text("subject"),
    removedBy: text("removed_by").notNull(),
    bot: text("bot"),
    reason: text("reason"),
    removedAt: integer("removed_at").notNull(),
  },
  (table) => [index("fact_removals_by_removed_at").on(table.removedAt)],
)

/** An invoice the owner issued or received; its total is the sum of its lines, its status follows allocations. */
export const invoices = sqliteTable(
  "invoices",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    direction: text("direction").notNull(),
    number: text("number"),
    issuerType: text("issuer_type"),
    issuerId: integer("issuer_id"),
    counterpartyType: text("counterparty_type").notNull(),
    counterpartyId: integer("counterparty_id").notNull(),
    projectId: integer("project_id").references(() => projects.id),
    currency: text("currency").notNull(),
    /** Minor units of `currency`. */
    total: integer("total").notNull(),
    issueDate: text("issue_date"),
    dueDate: text("due_date"),
    status: text("status").notNull(),
    review: text("review").notNull(),
    authorType: text("author_type").notNull(),
    authorId: integer("author_id").notNull(),
    model: text("model"),
    confirmedByType: text("confirmed_by_type"),
    confirmedById: integer("confirmed_by_id"),
    source: text("source").notNull(),
    metadata: text("metadata"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
    contractId: integer("contract_id").references(() => contracts.id),
    subscriptionId: integer("subscription_id").references(() => subscriptions.id),
  },
  (table) => [
    index("invoices_by_issuer_type_issuer_id").on(table.issuerType, table.issuerId),
    index("invoices_by_counterparty_type_counterparty_id").on(table.counterpartyType, table.counterpartyId),
    index("invoices_by_project_id").on(table.projectId),
    index("invoices_by_author_type_author_id").on(table.authorType, table.authorId),
    index("invoices_by_confirmed_by_type_confirmed_by_id").on(table.confirmedByType, table.confirmedById),
    index("invoices_by_contract_id").on(table.contractId),
    index("invoices_by_subscription_id").on(table.subscriptionId),
    check("invoices_metadata_json", sql`"metadata" IS NULL OR json_valid("metadata")`),
    check("invoices_issuer_pair", sql`("issuer_type" IS NULL) = ("issuer_id" IS NULL)`),
    check("invoices_confirmed_by_pair", sql`("confirmed_by_type" IS NULL) = ("confirmed_by_id" IS NULL)`),
    check("invoices_total_not_negative", sql`"total" IS NULL OR "total" >= 0`),
  ],
)

export const invoiceLines = sqliteTable(
  "invoice_lines",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    invoiceId: integer("invoice_id")
      .notNull()
      .references(() => invoices.id),
    position: integer("position").notNull(),
    description: text("description").notNull(),
    /** A decimal as text: never a float. */
    quantity: text("quantity").notNull(),
    unitPrice: integer("unit_price"),
    amount: integer("amount").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    catalogItemId: integer("catalog_item_id").references(() => catalogItems.id),
  },
  (table) => [
    unique().on(table.invoiceId, table.position),
    index("invoice_lines_by_catalog_item_id").on(table.catalogItemId),
    check("invoice_lines_amount_not_negative", sql`"amount" IS NULL OR "amount" >= 0`),
    check("invoice_lines_unit_price_not_negative", sql`"unit_price" IS NULL OR "unit_price" >= 0`),
  ],
)

/** Money that moved to or from the owner, in minor units of its currency. */
export const payments = sqliteTable(
  "payments",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    direction: text("direction").notNull(),
    payerType: text("payer_type"),
    payerId: integer("payer_id"),
    payeeType: text("payee_type"),
    payeeId: integer("payee_id"),
    amount: integer("amount").notNull(),
    currency: text("currency").notNull(),
    paymentDate: text("payment_date").notNull(),
    reference: text("reference"),
    projectId: integer("project_id").references(() => projects.id),
    review: text("review").notNull(),
    authorType: text("author_type").notNull(),
    authorId: integer("author_id").notNull(),
    model: text("model"),
    confirmedByType: text("confirmed_by_type"),
    confirmedById: integer("confirmed_by_id"),
    source: text("source").notNull(),
    metadata: text("metadata"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
    refundOf: integer("refund_of").references((): AnySQLiteColumn => payments.id),
    subscriptionId: integer("subscription_id").references(() => subscriptions.id),
  },
  (table) => [
    index("payments_by_payer_type_payer_id").on(table.payerType, table.payerId),
    index("payments_by_payee_type_payee_id").on(table.payeeType, table.payeeId),
    index("payments_by_project_id").on(table.projectId),
    index("payments_by_author_type_author_id").on(table.authorType, table.authorId),
    index("payments_by_confirmed_by_type_confirmed_by_id").on(table.confirmedByType, table.confirmedById),
    index("payments_by_refund_of").on(table.refundOf),
    index("payments_by_subscription_id").on(table.subscriptionId),
    check("payments_metadata_json", sql`"metadata" IS NULL OR json_valid("metadata")`),
    check("payments_payer_pair", sql`("payer_type" IS NULL) = ("payer_id" IS NULL)`),
    check("payments_payee_pair", sql`("payee_type" IS NULL) = ("payee_id" IS NULL)`),
    check("payments_confirmed_by_pair", sql`("confirmed_by_type" IS NULL) = ("confirmed_by_id" IS NULL)`),
  ],
)

/** How much of a payment settles an invoice; triggers keep it within both and in one currency. */
export const paymentAllocations = sqliteTable(
  "payment_allocations",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    paymentId: integer("payment_id")
      .notNull()
      .references(() => payments.id),
    invoiceId: integer("invoice_id")
      .notNull()
      .references(() => invoices.id),
    amount: integer("amount").notNull(),
    authorType: text("author_type").notNull(),
    authorId: integer("author_id").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    unique().on(table.paymentId, table.invoiceId),
    index("payment_allocations_by_invoice_id").on(table.invoiceId),
    index("payment_allocations_by_author_type_author_id").on(table.authorType, table.authorId),
  ],
)

export const orders = sqliteTable(
  "orders",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    customerType: text("customer_type").notNull(),
    customerId: integer("customer_id").notNull(),
    purpose: text("purpose").notNull(),
    supplierType: text("supplier_type"),
    supplierId: integer("supplier_id"),
    supplierName: text("supplier_name").notNull(),
    number: text("number"),
    currency: text("currency"),
    /** Minor units of `currency`. */
    total: integer("total"),
    status: text("status").notNull(),
    orderDate: text("order_date"),
    fulfilledDate: text("fulfilled_date"),
    invoiceId: integer("invoice_id").references(() => invoices.id),
    paymentId: integer("payment_id").references(() => payments.id),
    projectId: integer("project_id").references(() => projects.id),
    review: text("review").notNull(),
    authorType: text("author_type").notNull(),
    authorId: integer("author_id").notNull(),
    model: text("model"),
    confirmedByType: text("confirmed_by_type"),
    confirmedById: integer("confirmed_by_id"),
    source: text("source").notNull(),
    metadata: text("metadata"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
    sourceUrl: text("source_url"),
    contractId: integer("contract_id").references(() => contracts.id),
    dealId: integer("deal_id").references(() => deals.id),
    direction: text("direction").notNull().default("purchase"),
  },
  (table) => [
    index("orders_by_customer_type_customer_id").on(table.customerType, table.customerId),
    index("orders_by_supplier_type_supplier_id").on(table.supplierType, table.supplierId),
    index("orders_by_invoice_id").on(table.invoiceId),
    index("orders_by_payment_id").on(table.paymentId),
    index("orders_by_project_id").on(table.projectId),
    index("orders_by_author_type_author_id").on(table.authorType, table.authorId),
    index("orders_by_confirmed_by_type_confirmed_by_id").on(table.confirmedByType, table.confirmedById),
    index("orders_by_contract_id").on(table.contractId),
    index("orders_by_deal_id").on(table.dealId),
    check("orders_metadata_json", sql`"metadata" IS NULL OR json_valid("metadata")`),
    check("orders_supplier_pair", sql`("supplier_type" IS NULL) = ("supplier_id" IS NULL)`),
    check("orders_confirmed_by_pair", sql`("confirmed_by_type" IS NULL) = ("confirmed_by_id" IS NULL)`),
    check("orders_total_not_negative", sql`"total" IS NULL OR "total" >= 0`),
  ],
)

/** A sales pipeline: the stages a deal or a lead goes through, in order; the owner's own or a CRM account's. */
export const pipelines = sqliteTable(
  "pipelines",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: integer("account_id").references(() => accounts.id),
    externalId: text("external_id"),
    kind: text("kind").notNull().default("deal"),
    name: text("name").notNull(),
    nameFolded: text("name_folded").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (table) => [
    uniqueIndex("pipelines_by_account_id_kind_external_id")
      .on(table.accountId, table.kind, table.externalId)
      .where(sql`account_id IS NOT NULL AND external_id IS NOT NULL`),
    uniqueIndex("pipelines_by_name_folded_kind").on(table.nameFolded, table.kind).where(sql`account_id IS NULL`),
  ],
)

export const pipelineStages = sqliteTable(
  "pipeline_stages",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    pipelineId: integer("pipeline_id")
      .notNull()
      .references(() => pipelines.id),
    name: text("name").notNull(),
    nameFolded: text("name_folded").notNull(),
    position: integer("position").notNull(),
    outcome: text("outcome").notNull().default("open"),
    externalId: text("external_id"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
    baseStageId: integer("base_stage_id").references((): AnySQLiteColumn => pipelineStages.id),
    baseConfirmed: integer("base_confirmed").notNull().default(0),
  },
  (table) => [
    unique().on(table.pipelineId, table.nameFolded),
    uniqueIndex("pipeline_stages_by_pipeline_id_external_id")
      .on(table.pipelineId, table.externalId)
      .where(sql`external_id IS NOT NULL`),
    index("pipeline_stages_by_pipeline_id_position").on(table.pipelineId, table.position),
    index("pipeline_stages_by_base_stage_id").on(table.baseStageId),
  ],
)

/** A deal: what the owner hopes to sell, where it stands in its pipeline, and whether it ended. */
export const deals = sqliteTable(
  "deals",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    title: text("title").notNull(),
    organizationId: integer("organization_id").references(() => organizations.id),
    projectId: integer("project_id").references(() => projects.id),
    stageId: integer("stage_id")
      .notNull()
      .references(() => pipelineStages.id),
    status: text("status").notNull(),
    currency: text("currency"),
    amount: integer("amount"),
    closeDate: text("close_date"),
    closedDate: text("closed_date"),
    rank: real("rank"),
    accountId: integer("account_id").references(() => accounts.id),
    externalId: text("external_id"),
    authorType: text("author_type").notNull(),
    authorId: integer("author_id").notNull(),
    model: text("model"),
    source: text("source").notNull(),
    metadata: text("metadata"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (table) => [
    uniqueIndex("deals_by_account_id_external_id")
      .on(table.accountId, table.externalId)
      .where(sql`account_id IS NOT NULL AND external_id IS NOT NULL`),
    index("deals_by_organization_id").on(table.organizationId),
    index("deals_by_project_id").on(table.projectId),
    index("deals_by_stage_id").on(table.stageId),
    index("deals_by_author_type_author_id").on(table.authorType, table.authorId),
    check("deals_metadata_json", sql`"metadata" IS NULL OR json_valid("metadata")`),
    check("deals_amount_not_negative", sql`"amount" IS NULL OR "amount" >= 0`),
  ],
)

/** A lead: a first contact not yet a deal, in a lead pipeline; `deal_id` is the deal it became. */
export const leads = sqliteTable(
  "leads",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    title: text("title").notNull(),
    organizationId: integer("organization_id").references(() => organizations.id),
    projectId: integer("project_id").references(() => projects.id),
    stageId: integer("stage_id")
      .notNull()
      .references(() => pipelineStages.id),
    status: text("status").notNull(),
    currency: text("currency"),
    amount: integer("amount"),
    closeDate: text("close_date"),
    closedDate: text("closed_date"),
    rank: real("rank"),
    dealId: integer("deal_id").references(() => deals.id),
    accountId: integer("account_id").references(() => accounts.id),
    externalId: text("external_id"),
    authorType: text("author_type").notNull(),
    authorId: integer("author_id").notNull(),
    model: text("model"),
    source: text("source").notNull(),
    metadata: text("metadata"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (table) => [
    uniqueIndex("leads_by_account_id_external_id")
      .on(table.accountId, table.externalId)
      .where(sql`account_id IS NOT NULL AND external_id IS NOT NULL`),
    index("leads_by_organization_id").on(table.organizationId),
    index("leads_by_project_id").on(table.projectId),
    index("leads_by_stage_id").on(table.stageId),
    index("leads_by_deal_id").on(table.dealId),
    index("leads_by_author_type_author_id").on(table.authorType, table.authorId),
    check("leads_metadata_json", sql`"metadata" IS NULL OR json_valid("metadata")`),
    check("leads_amount_not_negative", sql`"amount" IS NULL OR "amount" >= 0`),
  ],
)

/** Each stage a deal or a lead entered and when, written by triggers, so conversion between stages can be counted. */
export const pipelineStageChanges = sqliteTable(
  "pipeline_stage_changes",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    itemType: text("item_type").notNull(),
    itemId: integer("item_id").notNull(),
    pipelineId: integer("pipeline_id")
      .notNull()
      .references(() => pipelines.id),
    fromStageId: integer("from_stage_id").references(() => pipelineStages.id),
    toStageId: integer("to_stage_id")
      .notNull()
      .references(() => pipelineStages.id),
    changedAt: integer("changed_at").notNull(),
  },
  (table) => [
    index("pipeline_stage_changes_by_item_type_item_id").on(table.itemType, table.itemId),
    index("pipeline_stage_changes_by_pipeline_id").on(table.pipelineId),
    index("pipeline_stage_changes_by_from_stage_id").on(table.fromStageId),
    index("pipeline_stage_changes_by_to_stage_id").on(table.toStageId),
  ],
)

/** A CRM account's own fields on one kind; their values stay in each row's `metadata`, keyed by code. */
export const crmFields = sqliteTable(
  "crm_fields",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    kind: text("kind").notNull(),
    code: text("code").notNull(),
    label: text("label"),
    type: text("type").notNull(),
    multiple: integer("multiple").notNull(),
    filterable: integer("filterable").notNull(),
    options: text("options"),
    position: integer("position").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (table) => [
    unique().on(table.accountId, table.kind, table.code),
    check("crm_fields_options_json", sql`"options" IS NULL OR json_valid("options")`),
  ],
)

/** A downloaded file of a CRM record with its text; never a download link. Only CRM code reads it, under the viewer. */
export const crmFiles = sqliteTable(
  "crm_files",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    externalId: text("external_id").notNull(),
    ownerKind: text("owner_kind").notNull(),
    ownerId: text("owner_id").notNull(),
    ownerAssignee: text("owner_assignee"),
    source: text("source").notNull(),
    name: text("name").notNull(),
    nameFolded: text("name_folded").notNull(),
    mime: text("mime"),
    size: integer("size"),
    externalCreatedAt: integer("external_created_at"),
    localPath: text("local_path"),
    contentSha256: text("content_sha256"),
    text: text("text"),
    normalizedText: text("normalized_text"),
    extraction: text("extraction"),
    extractionError: text("extraction_error"),
    downloadedBy: text("downloaded_by"),
    downloadedAt: integer("downloaded_at").notNull(),
  },
  (table) => [
    unique().on(table.accountId, table.externalId),
    index("crm_files_by_account_id_owner_kind_owner_id").on(table.accountId, table.ownerKind, table.ownerId),
  ],
)

/** What the owner or a supplier sells, a product or a service; a line copies its price and never reads it back. */
export const catalogItems = sqliteTable(
  "catalog_items",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    kind: text("kind").notNull(),
    name: text("name").notNull(),
    nameFolded: text("name_folded").notNull(),
    sku: text("sku"),
    supplierType: text("supplier_type"),
    supplierId: integer("supplier_id"),
    unit: text("unit"),
    unitPrice: integer("unit_price"),
    currency: text("currency"),
    description: text("description"),
    archivedDate: text("archived_date"),
    authorType: text("author_type").notNull(),
    authorId: integer("author_id").notNull(),
    model: text("model"),
    source: text("source").notNull(),
    metadata: text("metadata"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (table) => [
    uniqueIndex("catalog_items_by_supplier_type_supplier_id_sku")
      .on(table.supplierType, table.supplierId, table.sku)
      .where(sql`supplier_id IS NOT NULL AND sku IS NOT NULL AND deleted_at IS NULL`),
    uniqueIndex("catalog_items_by_sku")
      .on(table.sku)
      .where(sql`supplier_id IS NULL AND sku IS NOT NULL AND deleted_at IS NULL`),
    index("catalog_items_by_name_folded").on(table.nameFolded),
    index("catalog_items_by_author_type_author_id").on(table.authorType, table.authorId),
    check("catalog_items_metadata_json", sql`"metadata" IS NULL OR json_valid("metadata")`),
    check("catalog_items_supplier_pair", sql`("supplier_type" IS NULL) = ("supplier_id" IS NULL)`),
    check("catalog_items_unit_price_not_negative", sql`"unit_price" IS NULL OR "unit_price" >= 0`),
  ],
)

export const orderLines = sqliteTable(
  "order_lines",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    orderId: integer("order_id")
      .notNull()
      .references(() => orders.id),
    position: integer("position").notNull(),
    description: text("description").notNull(),
    quantity: text("quantity").notNull(),
    unitPrice: integer("unit_price"),
    amount: integer("amount").notNull(),
    catalogItemId: integer("catalog_item_id").references(() => catalogItems.id),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    unique().on(table.orderId, table.position),
    index("order_lines_by_catalog_item_id").on(table.catalogItemId),
    check("order_lines_amount_not_negative", sql`"amount" IS NULL OR "amount" >= 0`),
    check("order_lines_unit_price_not_negative", sql`"unit_price" IS NULL OR "unit_price" >= 0`),
  ],
)

/** A contract the owner works under; parties are relationships, the document an `attached` link. */
export const contracts = sqliteTable(
  "contracts",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    name: text("name").notNull(),
    number: text("number"),
    kind: text("kind").notNull(),
    status: text("status").notNull(),
    signedDate: text("signed_date"),
    effectiveDate: text("effective_date"),
    expirationDate: text("expiration_date"),
    autoRenew: integer("auto_renew").notNull().default(0),
    renewalCount: integer("renewal_count"),
    renewalUnit: text("renewal_unit"),
    noticeDays: integer("notice_days"),
    terms: text("terms"),
    value: integer("value"),
    currency: text("currency"),
    projectId: integer("project_id").references(() => projects.id),
    dealId: integer("deal_id").references(() => deals.id),
    review: text("review").notNull(),
    authorType: text("author_type").notNull(),
    authorId: integer("author_id").notNull(),
    model: text("model"),
    confirmedByType: text("confirmed_by_type"),
    confirmedById: integer("confirmed_by_id"),
    source: text("source").notNull(),
    metadata: text("metadata"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (table) => [
    index("contracts_by_project_id").on(table.projectId),
    index("contracts_by_deal_id").on(table.dealId),
    index("contracts_by_author_type_author_id").on(table.authorType, table.authorId),
    index("contracts_by_confirmed_by_type_confirmed_by_id").on(table.confirmedByType, table.confirmedById),
    check("contracts_metadata_json", sql`"metadata" IS NULL OR json_valid("metadata")`),
    check("contracts_confirmed_by_pair", sql`("confirmed_by_type" IS NULL) = ("confirmed_by_id" IS NULL)`),
    check("contracts_value_not_negative", sql`"value" IS NULL OR "value" >= 0`),
  ],
)

/** A subscription the owner bills or pays; its prices are `subscription_prices`, each a row of its own. */
export const subscriptions = sqliteTable(
  "subscriptions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    name: text("name").notNull(),
    direction: text("direction").notNull(),
    supplierType: text("supplier_type").notNull(),
    supplierId: integer("supplier_id").notNull(),
    customerType: text("customer_type").notNull(),
    customerId: integer("customer_id").notNull(),
    catalogItemId: integer("catalog_item_id").references(() => catalogItems.id),
    contractId: integer("contract_id").references(() => contracts.id),
    projectId: integer("project_id").references(() => projects.id),
    status: text("status").notNull(),
    intervalCount: integer("interval_count").notNull(),
    intervalUnit: text("interval_unit").notNull(),
    startDate: text("start_date").notNull(),
    trialEndDate: text("trial_end_date"),
    nextRenewalDate: text("next_renewal_date"),
    cancelledDate: text("cancelled_date"),
    endDate: text("end_date"),
    review: text("review").notNull(),
    authorType: text("author_type").notNull(),
    authorId: integer("author_id").notNull(),
    model: text("model"),
    confirmedByType: text("confirmed_by_type"),
    confirmedById: integer("confirmed_by_id"),
    source: text("source").notNull(),
    metadata: text("metadata"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (table) => [
    index("subscriptions_by_supplier_type_supplier_id").on(table.supplierType, table.supplierId),
    index("subscriptions_by_customer_type_customer_id").on(table.customerType, table.customerId),
    index("subscriptions_by_catalog_item_id").on(table.catalogItemId),
    index("subscriptions_by_contract_id").on(table.contractId),
    index("subscriptions_by_project_id").on(table.projectId),
    index("subscriptions_by_author_type_author_id").on(table.authorType, table.authorId),
    index("subscriptions_by_confirmed_by_type_confirmed_by_id").on(table.confirmedByType, table.confirmedById),
    check("subscriptions_metadata_json", sql`"metadata" IS NULL OR json_valid("metadata")`),
    check("subscriptions_confirmed_by_pair", sql`("confirmed_by_type" IS NULL) = ("confirmed_by_id" IS NULL)`),
  ],
)

export const subscriptionPrices = sqliteTable(
  "subscription_prices",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    subscriptionId: integer("subscription_id")
      .notNull()
      .references(() => subscriptions.id),
    amount: integer("amount").notNull(),
    currency: text("currency").notNull(),
    effectiveFrom: text("effective_from").notNull(),
    review: text("review").notNull(),
    authorType: text("author_type").notNull(),
    authorId: integer("author_id").notNull(),
    model: text("model"),
    confirmedByType: text("confirmed_by_type"),
    confirmedById: integer("confirmed_by_id"),
    source: text("source").notNull(),
    metadata: text("metadata"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("subscription_prices_by_subscription_id_effective_from")
      .on(table.subscriptionId, table.effectiveFrom)
      .where(sql`review <> 'rejected'`),
    index("subscription_prices_by_author_type_author_id").on(table.authorType, table.authorId),
    index("subscription_prices_by_confirmed_by_type_confirmed_by_id").on(table.confirmedByType, table.confirmedById),
    check("subscription_prices_metadata_json", sql`"metadata" IS NULL OR json_valid("metadata")`),
    check("subscription_prices_confirmed_by_pair", sql`("confirmed_by_type" IS NULL) = ("confirmed_by_id" IS NULL)`),
    check("subscription_prices_amount_not_negative", sql`"amount" IS NULL OR "amount" >= 0`),
  ],
)

/** A bank account, card, cash box or wallet, in one currency; its balance is computed from its transactions. */
export const financialAccounts = sqliteTable(
  "financial_accounts",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    name: text("name").notNull(),
    nameFolded: text("name_folded").notNull(),
    kind: text("kind").notNull(),
    currency: text("currency").notNull(),
    institution: text("institution"),
    numberHint: text("number_hint"),
    holderType: text("holder_type"),
    holderId: integer("holder_id"),
    openingBalance: integer("opening_balance"),
    openingDate: text("opening_date"),
    closedDate: text("closed_date"),
    authorType: text("author_type").notNull(),
    authorId: integer("author_id").notNull(),
    model: text("model"),
    source: text("source").notNull(),
    metadata: text("metadata"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (table) => [
    index("financial_accounts_by_name_folded").on(table.nameFolded),
    index("financial_accounts_by_holder_type_holder_id").on(table.holderType, table.holderId),
    index("financial_accounts_by_author_type_author_id").on(table.authorType, table.authorId),
    check("financial_accounts_metadata_json", sql`"metadata" IS NULL OR json_valid("metadata")`),
    check("financial_accounts_holder_pair", sql`("holder_type" IS NULL) = ("holder_id" IS NULL)`),
  ],
)

/** What a statement says moved on a financial account; a payment it settles is `payment_id`. */
export const financialTransactions = sqliteTable(
  "financial_transactions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    financialAccountId: integer("financial_account_id")
      .notNull()
      .references(() => financialAccounts.id),
    direction: text("direction").notNull(),
    amount: integer("amount").notNull(),
    currency: text("currency").notNull(),
    status: text("status").notNull(),
    statementDate: text("statement_date").notNull(),
    bookedDate: text("booked_date"),
    description: text("description"),
    counterpartyName: text("counterparty_name"),
    counterpartyType: text("counterparty_type"),
    counterpartyId: integer("counterparty_id"),
    reference: text("reference"),
    paymentId: integer("payment_id").references(() => payments.id),
    projectId: integer("project_id").references(() => projects.id),
    review: text("review").notNull(),
    authorType: text("author_type").notNull(),
    authorId: integer("author_id").notNull(),
    model: text("model"),
    confirmedByType: text("confirmed_by_type"),
    confirmedById: integer("confirmed_by_id"),
    source: text("source").notNull(),
    metadata: text("metadata"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (table) => [
    index("financial_transactions_by_financial_account_id_booked_date").on(table.financialAccountId, table.bookedDate),
    uniqueIndex("financial_transactions_by_payment_id")
      .on(table.paymentId)
      .where(sql`payment_id IS NOT NULL AND deleted_at IS NULL`),
    index("financial_transactions_by_counterparty_type_counterparty_id").on(
      table.counterpartyType,
      table.counterpartyId,
    ),
    index("financial_transactions_by_project_id").on(table.projectId),
    index("financial_transactions_by_author_type_author_id").on(table.authorType, table.authorId),
    index("financial_transactions_by_confirmed_by_type_confirmed_by_id").on(table.confirmedByType, table.confirmedById),
    check("financial_transactions_metadata_json", sql`"metadata" IS NULL OR json_valid("metadata")`),
    check("financial_transactions_counterparty_pair", sql`("counterparty_type" IS NULL) = ("counterparty_id" IS NULL)`),
    check("financial_transactions_confirmed_by_pair", sql`("confirmed_by_type" IS NULL) = ("confirmed_by_id" IS NULL)`),
  ],
)

export const transactionSplits = sqliteTable(
  "transaction_splits",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    transactionId: integer("transaction_id")
      .notNull()
      .references(() => financialTransactions.id),
    position: integer("position").notNull(),
    category: text("category").notNull(),
    categoryFolded: text("category_folded").notNull(),
    amount: integer("amount").notNull(),
    projectId: integer("project_id").references(() => projects.id),
    note: text("note"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    unique().on(table.transactionId, table.position),
    index("transaction_splits_by_category_folded").on(table.categoryFolded),
    index("transaction_splits_by_project_id").on(table.projectId),
  ],
)

export { decisionRequests } from "./schema/decision-requests.js"

export { enrichments } from "./schema/enrichments.js"
export { templates, templatesHistory } from "./schema/templates.js"

/** What a source said about one of its records, as it said it: the layer under the entity an import makes. */
export const records = sqliteTable(
  "records",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    type: text("type").notNull(),
    externalId: text("external_id").notNull(),
    fields: text("fields").notNull(),
    revision: integer("revision"),
    fingerprint: text("fingerprint").notNull(),
    entityType: text("entity_type"),
    entityId: integer("entity_id"),
    projectedFingerprint: text("projected_fingerprint"),
    batchId: text("batch_id").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
    createdEntity: integer("created_entity").notNull().default(0),
    units: text("units"),
  },
  (table) => [
    unique().on(table.accountId, table.type, table.externalId),
    index("records_by_account_id_batch_id").on(table.accountId, table.batchId),
    index("records_by_entity_type_entity_id").on(table.entityType, table.entityId),
    check("records_fields_json", sql`"fields" IS NULL OR json_valid("fields")`),
    check("records_entity_pair", sql`("entity_type" IS NULL) = ("entity_id" IS NULL)`),
  ],
)

export const recordRelations = sqliteTable(
  "record_relations",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    recordId: integer("record_id")
      .notNull()
      .references(() => records.id),
    role: text("role").notNull(),
    targetType: text("target_type").notNull(),
    targetExternalId: text("target_external_id").notNull(),
    targetId: integer("target_id").references(() => records.id),
    createdAt: integer("created_at").notNull(),
    amount: text("amount"),
    asRole: text("as_role"),
  },
  (table) => [
    unique().on(table.recordId, table.role, table.targetType, table.targetExternalId),
    index("record_relations_by_target_type_target_external_id").on(table.targetType, table.targetExternalId),
    index("record_relations_by_target_id").on(table.targetId),
  ],
)

export const proposedActions = sqliteTable(
  "proposed_actions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    kind: text("kind").notNull(),
    accountId: integer("account_id").references(() => accounts.id),
    targetType: text("target_type"),
    targetId: integer("target_id"),
    payload: text("payload"),
    reason: text("reason"),
    status: text("status").notNull(),
    proposedByType: text("proposed_by_type").notNull(),
    proposedById: integer("proposed_by_id").notNull(),
    decidedByType: text("decided_by_type"),
    decidedById: integer("decided_by_id"),
    decidedAt: integer("decided_at"),
    executedAt: integer("executed_at"),
    result: text("result"),
    error: text("error"),
    verdict: text("verdict"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    index("proposed_actions_by_status_created_at").on(table.status, table.createdAt),
    index("proposed_actions_by_account_id").on(table.accountId),
    index("proposed_actions_by_target_type_target_id").on(table.targetType, table.targetId),
    index("proposed_actions_by_proposed_by_type_proposed_by_id").on(table.proposedByType, table.proposedById),
    index("proposed_actions_by_decided_by_type_decided_by_id").on(table.decidedByType, table.decidedById),
    check("proposed_actions_payload_json", sql`"payload" IS NULL OR json_valid("payload")`),
    check("proposed_actions_result_json", sql`"result" IS NULL OR json_valid("result")`),
    check("proposed_actions_target_pair", sql`("target_type" IS NULL) = ("target_id" IS NULL)`),
    check("proposed_actions_decided_by_pair", sql`("decided_by_type" IS NULL) = ("decided_by_id" IS NULL)`),
  ],
)

export { notificationDeliveries, notificationRules, notifications } from "./schema/notifications.js"
export { systemEvents } from "./schema/system-events.js"
/** An audit trail that is itself readable by agents, so it names the target and never stores the arguments' text. */
export const agentActions = sqliteTable(
  "agent_actions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    actorType: text("actor_type").notNull(),
    actorId: integer("actor_id").notNull(),
    tool: text("tool").notNull(),
    tier: text("tier").notNull(),
    targetType: text("target_type"),
    targetId: integer("target_id"),
    status: text("status").notNull(),
    error: text("error"),
    startedAt: integer("started_at").notNull(),
    finishedAt: integer("finished_at"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("agent_actions_by_started_at_desc").on(desc(table.startedAt)),
    index("agent_actions_by_actor_type_actor_id").on(table.actorType, table.actorId),
    index("agent_actions_by_target_type_target_id").on(table.targetType, table.targetId),
    check("agent_actions_target_pair", sql`("target_type" IS NULL) = ("target_id" IS NULL)`),
  ],
)

export { canonicalTags } from "./schema/canonical-tags.js"

export const canonicalAutoTagClaims = sqliteTable(
  "canonical_auto_tag_claims",
  {
    chatId: integer("chat_id")
      .notNull()
      .references(() => chats.id),
    tagId: integer("tag_id")
      .notNull()
      .references(() => canonicalTags.id),
    algorithm: text("algorithm").notNull(),
    score: real("score").notNull(),
    fields: text("fields").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.chatId, table.tagId] }),
    index("canonical_auto_tag_claims_by_tag_id").on(table.tagId),
  ],
)

export { links } from "./schema/links.js"

/**
 * Every run of `search messages` and `stats messages show`, with the parameters as the caller gave them — never
 * a message or a result. A row with a name is a saved search; an identical unnamed run counts on its row.
 */
export const searches = sqliteTable(
  "searches",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    name: text("name").unique(),
    command: text("command").notNull(),
    params: text("params").notNull(),
    language: text("language").notNull(),
    version: integer("version").notNull(),
    fieldsVersion: integer("fields_version").notNull(),
    createdAt: integer("created_at").notNull(),
    lastRunAt: integer("last_run_at"),
    runs: integer("runs").notNull().default(0),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("searches_history").on(table.command, table.params).where(sql`name IS NULL`),
    index("searches_by_last_run").on(desc(table.lastRunAt)),
    check("searches_params_json", sql`"params" IS NULL OR json_valid("params")`),
  ],
)

/** Polymorphic, so no foreign key to the tagged row: triggers drop a tagging when its chat or message goes. */
export const taggings = sqliteTable(
  "taggings",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    tagId: integer("tag_id")
      .notNull()
      .references(() => canonicalTags.id),
    taggableType: text("taggable_type").notNull(),
    taggableId: integer("taggable_id").notNull(),
    main: integer("main").notNull().default(0),
    source: text("source").notNull(),
    authorType: text("author_type"),
    authorId: integer("author_id"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    unique().on(table.tagId, table.taggableType, table.taggableId),
    uniqueIndex("taggings_main_topic").on(table.taggableType, table.taggableId).where(sql`main = 1`),
    index("taggings_by_taggable_type_taggable_id").on(table.taggableType, table.taggableId),
    index("taggings_by_author_type_author_id").on(table.authorType, table.authorId),
    check("taggings_author_pair", sql`("author_type" IS NULL) = ("author_id" IS NULL)`),
  ],
)

export { tagConsolidations, tagRedirects } from "./schema/tag-consolidations.js"

export const entityLinkEvents = sqliteTable(
  "entity_link_events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    linkableType: text("linkable_type").notNull(),
    linkableId: integer("linkable_id").notNull(),
    entityType: text("entity_type").notNull(),
    fromEntityId: integer("from_entity_id"),
    toEntityId: integer("to_entity_id"),
    method: text("method").notNull(),
    confidence: real("confidence"),
    author: text("author").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("entity_link_events_by_linkable_type_linkable_id").on(table.linkableType, table.linkableId),
    index("entity_link_events_by_entity_type_to_entity_id").on(table.entityType, table.toEntityId),
  ],
)

export const linkReviews = sqliteTable(
  "link_reviews",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    linkableType: text("linkable_type").notNull(),
    linkableId: integer("linkable_id").notNull(),
    entityType: text("entity_type").notNull(),
    candidates: text("candidates").notNull(),
    reason: text("reason").notNull(),
    status: text("status").notNull(),
    chosenId: integer("chosen_id"),
    decidedBy: text("decided_by"),
    decidedAt: integer("decided_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    unique().on(table.linkableType, table.linkableId, table.entityType),
    index("link_reviews_by_status_created_at").on(table.status, table.createdAt),
    check("link_reviews_candidates_json", sql`"candidates" IS NULL OR json_valid("candidates")`),
  ],
)

export const conversations = sqliteTable(
  "conversations",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    chatId: integer("chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    firstMessageId: integer("first_message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    /** Written in batches under a new number, then made current at once: readers never see half a build. */
    build: integer("build").notNull(),
    firstAt: integer("first_at").notNull(),
    lastAt: integer("last_at").notNull(),
    messageCount: integer("message_count").notNull(),
    builtAt: integer("built_at").notNull(),
    algorithmVersion: integer("algorithm_version").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    index("conversations_by_chat").on(table.chatId, table.build, table.firstAt),
    index("conversations_by_first_message_id").on(table.firstMessageId),
  ],
)

export const conversationMessages = sqliteTable(
  "conversation_messages",
  {
    conversationId: integer("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    messageId: integer("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
  },
  // A message is in one conversation of each build; the current build and the one being written overlap.
  (table) => [
    primaryKey({ columns: [table.conversationId, table.messageId] }),
    index("conversation_messages_by_message_id").on(table.messageId),
  ],
)

export const conversationState = sqliteTable("conversation_state", {
  chatId: integer("chat_id")
    .primaryKey()
    .references(() => chats.id, { onDelete: "cascade" }),
  enabledAt: integer("enabled_at").notNull(),
  builtAt: integer("built_at"),
  algorithmVersion: integer("algorithm_version"),
  /** The build readers see; a higher one is being written, or failed. */
  currentBuild: integer("current_build"),
})

/** One model's vector for one chunk text; no owner: chunks of any kind share it, and it goes once none holds the text. */
export const embeddings = sqliteTable(
  "embeddings",
  {
    /** `<provider>:<model>:<dims>` — vectors of different models never mix. */
    model: text("model").notNull(),
    contentHash: text("content_hash").notNull(),
    dims: integer("dims").notNull(),
    /** Float32, little-endian. */
    vector: blob("vector", { mode: "buffer" }).notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.model, table.contentHash] })],
)

/**
 * How far a derived search index is built, one row per index. `watermark` is the highest row id when the
 * index was created: rows above it are indexed by triggers, rows up to it by batches that have reached
 * `filled_through`.
 */
export const searchIndexState = sqliteTable("search_index_state", {
  name: text("name").primaryKey(),
  watermark: integer("watermark").notNull(),
  filledThrough: integer("filled_through").notNull(),
  termsThrough: integer("terms_through").notNull(),
  normalizerVersion: integer("normalizer_version").notNull(),
  builtAt: integer("built_at"),
  /** The stemmer choices and Snowball version that built the stems row (`analyzerIdentity`); NULL until a fill claims it. */
  analyzer: text("analyzer"),
})

/** Derived: rebuilt from senders, recipients, participants, assignees and links, never the only copy of anything. */
export const involvements = sqliteTable(
  "involvements",
  {
    id: integer("id").primaryKey(),
    personId: integer("person_id").references(() => persons.id),
    identityId: integer("identity_id").references(() => identities.id),
    subjectType: text("subject_type").notNull(),
    subjectId: integer("subject_id").notNull(),
    role: text("role").notNull(),
    occurredAt: integer("occurred_at").notNull(),
    scope: text("scope").notNull(),
    accountId: integer("account_id").references(() => accounts.id),
    projectId: integer("project_id").references(() => projects.id),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("involvements_by_person").on(table.personId, desc(table.occurredAt)),
    index("involvements_by_identity").on(table.identityId, desc(table.occurredAt)),
    index("involvements_by_subject_type_subject_id").on(table.subjectType, table.subjectId),
    index("involvements_by_account_id").on(table.accountId),
    index("involvements_by_project_id").on(table.projectId),
  ],
)

/** Things whose `involvements` rows are stale. Triggers fill it; the drain in JS recomputes and empties it. */
export const involvementPending = sqliteTable(
  "involvement_pending",
  {
    id: integer("id").notNull(),
    indexableType: text("indexable_type").notNull(),
  },
  (table) => [primaryKey({ columns: [table.indexableType, table.id] })],
)

export const chunks = sqliteTable(
  "chunks",
  {
    id: integer("id").primaryKey(),
    chunkableType: text("chunkable_type").notNull(),
    chunkableId: integer("chunkable_id").notNull(),
    position: integer("position").notNull(),
    startOffset: integer("start_offset").notNull(),
    endOffset: integer("end_offset").notNull(),
    contentHash: text("content_hash").notNull(),
    scope: text("scope"),
    accountId: integer("account_id").references(() => accounts.id),
    projectId: integer("project_id").references(() => projects.id),
    occurredAt: integer("occurred_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    unique().on(table.chunkableType, table.chunkableId, table.position),
    index("chunks_by_content_hash").on(table.contentHash),
    index("chunks_by_scope_occurred_at").on(table.scope, table.occurredAt),
    index("chunks_by_account_id").on(table.accountId),
    index("chunks_by_project_id").on(table.projectId),
  ],
)

/** Which messages a conversation chunk is cut from; deleting either message deletes the chunk. */
export const chunkMessages = sqliteTable(
  "chunk_messages",
  {
    chunkId: integer("chunk_id")
      .primaryKey()
      .references(() => chunks.id, { onDelete: "cascade" }),
    firstMessageId: integer("first_message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    lastMessageId: integer("last_message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    /**
     * Set on a piece of one message longer than a chunk (`first_message_id` = `last_message_id`): the stretch
     * of its text the piece holds, as offsets. `NULL` is the whole of every message in range.
     */
    textStart: integer("text_start"),
    textEnd: integer("text_end"),
  },
  (table) => [
    index("chunk_messages_by_first_message_id").on(table.firstMessageId),
    index("chunk_messages_by_last_message_id").on(table.lastMessageId),
  ],
)

/**
 * A phone, e-mail address, link, document or known person's name found in one place of one stored text. Derived: `mentions rebuild`
 * finds them again, and a `linked` or `dismissed` decision moves to the new row with the same kind and value.
 */
export const mentions = sqliteTable(
  "mentions",
  {
    id: integer("id").primaryKey(),
    kind: text("kind").notNull(),
    sourceType: text("source_type").notNull(),
    sourceId: integer("source_id").notNull(),
    sourceField: text("source_field").notNull(),
    startOffset: integer("start_offset").notNull(),
    endOffset: integer("end_offset").notNull(),
    value: text("value").notNull(),
    domain: text("domain"),
    method: text("method").notNull(),
    version: integer("version").notNull(),
    confidence: real("confidence").notNull(),
    status: text("status").notNull(),
    targetType: text("target_type"),
    targetId: integer("target_id"),
    author: text("author"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    unique().on(table.sourceType, table.sourceId, table.sourceField, table.startOffset, table.kind),
    index("mentions_by_kind_value").on(table.kind, table.value),
    index("mentions_by_domain").on(table.domain).where(sql`domain IS NOT NULL`),
    index("mentions_by_status_kind").on(table.status, table.kind),
    index("mentions_by_target_type_target_id").on(table.targetType, table.targetId).where(sql`target_id IS NOT NULL`),
  ],
)

/** Texts written or edited since their mentions were found: queued by triggers, emptied by JS. */
export const mentionPending = sqliteTable(
  "mention_pending",
  {
    sourceType: text("source_type").notNull(),
    sourceId: integer("source_id").notNull(),
  },
  (table) => [primaryKey({ columns: [table.sourceType, table.sourceId] })],
)

/**
 * One sqlite-vec `vec0` table per embedding model, `vector_index_<id>`, created at run time with its trigger since
 * its width is the model's: a row per chunk with a vector of that model, rowid `chunks.id` (`vector-index.ts`).
 */
export const vectorIndexes = sqliteTable("vector_indexes", {
  id: integer("id").primaryKey(),
  model: text("model").notNull().unique(),
  dims: integer("dims").notNull(),
  /** Float: 1 once it holds every vector, until then searches scan; 2: int8, which older builds leave alone. */
  ready: integer("ready").notNull(),
  /** The last `content_hash` the fill of older float vectors reached. */
  filledThrough: text("filled_through").notNull(),
  /** What searches read: `float`, `vector_index_<id>`, or `int8`, `vector_index_int8_<id>` rescored by `embeddings`. */
  format: text("format").notNull().default("float"),
  /** While the int8 index is filled: the last `content_hash` the fill reached; null once it holds every vector. */
  building: text("building"),
})

/** Always empty: each changed chunk's id passes through it, for `model`'s index or, with none, every model's. */
export const vectorIndexRedo = sqliteTable("vector_index_redo", {
  chunkId: integer("chunk_id").notNull(),
  model: text("model"),
})

/** One built chat's readiness for one model, counted once; triggers drop the row when what it counts changes. */
export const conversationReadiness = sqliteTable(
  "conversation_readiness",
  {
    chatId: integer("chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    model: text("model").notNull(),
    newCount: integer("new_count").notNull(),
    editedCount: integer("edited_count").notNull(),
    deletedCount: integer("deleted_count").notNull(),
    chunks: integer("chunks").notNull(),
    embeddedCount: integer("embedded_count").notNull(),
    current: integer("current").notNull(),
    stale: integer("stale").notNull(),
    countedAt: integer("counted_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.chatId, table.model] }),
    index("conversation_readiness_by_model").on(table.model),
  ],
)

/**
 * One team, user, workflow state, label, project, issue or comment of an issue tracker account, as last synced. The
 * columns are what lists, filters and search read; the rest of the record is `data`, JSON in the domain's field names.
 */
export const trackerItems = sqliteTable(
  "tracker_items",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    kind: text("kind").notNull(),
    externalId: text("external_id").notNull(),
    /** A comment's issue, an issue's team, a state's or a label's team: the tracker's id. */
    parentId: text("parent_id"),
    title: text("title").notNull(),
    titleFolded: text("title_folded").notNull(),
    body: text("body"),
    normalizedText: text("normalized_text").notNull(),
    data: text("data").notNull(),
    sourceCreatedAt: integer("source_created_at"),
    sourceUpdatedAt: integer("source_updated_at"),
    archivedAt: integer("archived_at"),
    /** The tracker no longer lists it. */
    deletedAt: integer("deleted_at"),
    syncedAt: integer("synced_at").notNull(),
    /** Computed by SQLite from `data`, so a row an older build writes has it too. */
    keyFolded: text("key_folded").generatedAlwaysAs(sql`upper(json_extract(data, '$.key'))`, { mode: "virtual" }),
    /** Its container left the chosen ones: reads skip it until it is chosen again. */
    outOfScopeAt: integer("out_of_scope_at"),
  },
  (table) => [
    unique().on(table.accountId, table.kind, table.externalId),
    index("tracker_items_by_account_id_kind_parent_id").on(table.accountId, table.kind, table.parentId),
    index("tracker_items_by_account_id_key_folded").on(table.accountId, table.keyFolded).where(sql`kind = 'issue'`),
    index("tracker_items_out_of_scope").on(table.accountId).where(sql`out_of_scope_at IS NOT NULL`),
    check("tracker_items_data_json", sql`"data" IS NULL OR json_valid("data")`),
  ],
)

/** A repository of a code host account (GitHub, GitLab, Gerrit, Mercurial, Subversion, Perforce), chosen one by one. A rename or transfer keeps the row; only the repository's own read sets `status`. */
export const codeRepositories = sqliteTable(
  "code_repositories",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    provider: text("provider").notNull(),
    externalId: text("external_id").notNull(),
    nodeId: text("node_id"),
    host: text("host").notNull(),
    fullName: text("full_name").notNull(),
    fullNameFolded: text("full_name_folded").notNull(),
    vcs: text("vcs").notNull(),
    defaultRef: text("default_ref"),
    visibility: text("visibility"),
    archived: integer("archived").notNull().default(0),
    forkOfExternalId: text("fork_of_external_id"),
    description: text("description"),
    normalizedText: text("normalized_text").notNull(),
    language: text("language"),
    license: text("license"),
    url: text("url"),
    externalCreatedAt: integer("external_created_at"),
    externalUpdatedAt: integer("external_updated_at"),
    pushedAt: integer("pushed_at"),
    status: text("status").notNull().default("active"),
    statusChangedAt: integer("status_changed_at"),
    backfillFrom: integer("backfill_from"),
    backfillDoneAt: integer("backfill_done_at"),
    cloneHeadExternalId: text("clone_head_external_id"),
    metadata: text("metadata"),
    seenAt: integer("seen_at").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (table) => [
    unique().on(table.accountId, table.externalId),
    index("code_repositories_by_name").on(table.accountId, table.fullNameFolded),
    check("code_repositories_metadata_json", sql`"metadata" IS NULL OR json_valid("metadata")`),
  ],
)

/** Who wrote or did something on a code host, scoped to the account: a user, a bot, a team, or a git signature no provider user claims. Joined to a person by exact e-mail when read; nothing here writes to the people graph. */
export const codeIdentities = sqliteTable(
  "code_identities",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    externalId: text("external_id").notNull(),
    kind: text("kind").notNull(),
    login: text("login"),
    loginFolded: text("login_folded"),
    name: text("name"),
    email: text("email"),
    url: text("url"),
    metadata: text("metadata"),
    seenAt: integer("seen_at").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    unique().on(table.accountId, table.externalId),
    index("code_identities_by_login").on(table.accountId, table.loginFolded),
    index("code_identities_by_email").on(table.email).where(sql`email IS NOT NULL`),
    check("code_identities_metadata_json", sql`"metadata" IS NULL OR json_valid("metadata")`),
  ],
)

/** A branch, tag, bookmark, stream or label of a repository. Its head is the open row of `code_ref_heads`, never a column here. */
export const codeRefs = sqliteTable(
  "code_refs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    repositoryId: integer("repository_id")
      .notNull()
      .references(() => codeRepositories.id),
    externalId: text("external_id").notNull(),
    kind: text("kind").notNull(),
    name: text("name").notNull(),
    seenAt: integer("seen_at").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (table) => [unique().on(table.repositoryId, table.externalId), index("code_refs_by_account").on(table.accountId)],
)

/** The revisions a ref has pointed at, as syncs saw them; the row with no `ended_at` is the current head. A child list: it reaches the account through its ref. */
export const codeRefHeads = sqliteTable(
  "code_ref_heads",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    refId: integer("ref_id")
      .notNull()
      .references(() => codeRefs.id),
    revisionExternalId: text("revision_external_id").notNull(),
    revisionId: integer("revision_id").references(() => codeRevisions.id),
    observedAt: integer("observed_at").notNull(),
    endedAt: integer("ended_at"),
    forced: integer("forced"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("code_ref_heads_by_ref").on(table.refId, desc(table.observedAt)),
    uniqueIndex("code_ref_heads_current").on(table.refId).where(sql`ended_at IS NULL`),
    index("code_ref_heads_by_revision").on(table.revisionId),
    index("code_ref_heads_unresolved").on(table.revisionExternalId).where(sql`revision_id IS NULL`),
  ],
)

/** A commit, changeset, revision or submitted changelist of a repository: its message and metadata, never its contents. A sha is unique only inside its repository, so a fork's copy is a row of its own. */
export const codeRevisions = sqliteTable(
  "code_revisions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    repositoryId: integer("repository_id")
      .notNull()
      .references(() => codeRepositories.id),
    externalId: text("external_id").notNull(),
    authorIdentityId: integer("author_identity_id").references(() => codeIdentities.id),
    authorName: text("author_name"),
    authorEmail: text("author_email"),
    authoredAt: integer("authored_at"),
    committerIdentityId: integer("committer_identity_id").references(() => codeIdentities.id),
    committerName: text("committer_name"),
    committerEmail: text("committer_email"),
    committedAt: integer("committed_at").notNull(),
    title: text("title").notNull(),
    titleFolded: text("title_folded").notNull(),
    body: text("body"),
    normalizedText: text("normalized_text").notNull(),
    additions: integer("additions"),
    deletions: integer("deletions"),
    filesCount: integer("files_count"),
    filesStatus: text("files_status").notNull().default("none"),
    filesSource: text("files_source"),
    generation: integer("generation"),
    agent: text("agent"),
    agentModel: text("agent_model"),
    agentEvidence: text("agent_evidence"),
    unreachableAt: integer("unreachable_at"),
    filesQueued: integer("files_queued").notNull().default(0),
    url: text("url"),
    metadata: text("metadata"),
    seenAt: integer("seen_at").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (table) => [
    unique().on(table.repositoryId, table.externalId),
    index("code_revisions_by_account").on(table.accountId),
    index("code_revisions_by_time").on(table.repositoryId, desc(table.committedAt)),
    index("code_revisions_by_author").on(table.authorIdentityId, table.committedAt),
    index("code_revisions_by_committer").on(table.committerIdentityId),
    index("code_revisions_by_agent").on(table.accountId, table.agent, table.committedAt).where(sql`agent IS NOT NULL`),
    check("code_revisions_agent_evidence_json", sql`"agent_evidence" IS NULL OR json_valid("agent_evidence")`),
    check("code_revisions_metadata_json", sql`"metadata" IS NULL OR json_valid("metadata")`),
  ],
)

/** A revision's parents, written once with it. A child list: it reaches the account through its revision. */
export const codeRevisionParents = sqliteTable(
  "code_revision_parents",
  {
    revisionId: integer("revision_id")
      .notNull()
      .references(() => codeRevisions.id),
    position: integer("position").notNull(),
    repositoryId: integer("repository_id")
      .notNull()
      .references(() => codeRepositories.id),
    parentExternalId: text("parent_external_id").notNull(),
    parentId: integer("parent_id").references(() => codeRevisions.id),
    boundaryAt: integer("boundary_at"),
  },
  (table) => [
    primaryKey({ columns: [table.revisionId, table.position] }),
    index("code_revision_parents_by_parent").on(table.parentId),
    index("code_revision_parents_by_sha").on(table.repositoryId, table.parentExternalId),
    index("code_revision_parents_unresolved")
      .on(table.repositoryId)
      .where(sql`parent_id IS NULL AND boundary_at IS NULL`),
  ],
)

/** The files a revision touched and how many lines, never their contents. Time and author are copied from the revision so the path index answers alone. A child list: it reaches the account through its revision. */
export const codeRevisionFiles = sqliteTable(
  "code_revision_files",
  {
    revisionId: integer("revision_id")
      .notNull()
      .references(() => codeRevisions.id),
    position: integer("position").notNull(),
    repositoryId: integer("repository_id")
      .notNull()
      .references(() => codeRepositories.id),
    path: text("path").notNull(),
    oldPath: text("old_path"),
    status: text("status").notNull(),
    additions: integer("additions"),
    deletions: integer("deletions"),
    committedAt: integer("committed_at").notNull(),
    authorIdentityId: integer("author_identity_id").references(() => codeIdentities.id),
  },
  (table) => [
    primaryKey({ columns: [table.revisionId, table.position] }),
    index("code_revision_files_by_path").on(
      table.repositoryId,
      table.path,
      desc(table.committedAt),
      table.authorIdentityId,
      table.revisionId,
    ),
    index("code_revision_files_by_author").on(table.authorIdentityId),
  ],
)

/** A pull request, merge request, Gerrit change or Swarm review. Its files, revisions, reviews and comments are read per change. */
export const codeChanges = sqliteTable(
  "code_changes",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    repositoryId: integer("repository_id")
      .notNull()
      .references(() => codeRepositories.id),
    externalId: text("external_id").notNull(),
    nodeId: text("node_id"),
    number: integer("number").notNull(),
    title: text("title").notNull(),
    titleFolded: text("title_folded").notNull(),
    body: text("body"),
    normalizedText: text("normalized_text").notNull(),
    status: text("status").notNull(),
    draft: integer("draft").notNull().default(0),
    mergeMethod: text("merge_method"),
    reviewDecision: text("review_decision"),
    authorIdentityId: integer("author_identity_id").references(() => codeIdentities.id),
    sourceRef: text("source_ref"),
    sourceRepositoryExternalId: text("source_repository_external_id"),
    sourceRevisionExternalId: text("source_revision_external_id"),
    targetRef: text("target_ref"),
    targetRevisionExternalId: text("target_revision_external_id"),
    mergeRevisionExternalId: text("merge_revision_external_id"),
    mergedByIdentityId: integer("merged_by_identity_id").references(() => codeIdentities.id),
    externalCreatedAt: integer("external_created_at").notNull(),
    externalUpdatedAt: integer("external_updated_at").notNull(),
    firstReviewAt: integer("first_review_at"),
    approvedAt: integer("approved_at"),
    mergedAt: integer("merged_at"),
    closedAt: integer("closed_at"),
    additions: integer("additions"),
    deletions: integer("deletions"),
    filesCount: integer("files_count"),
    filesStatus: text("files_status").notNull().default("none"),
    revisionsCount: integer("revisions_count"),
    revisionsStatus: text("revisions_status").notNull().default("none"),
    readAt: integer("read_at"),
    reviewsReadAt: integer("reviews_read_at"),
    agent: text("agent"),
    agentModel: text("agent_model"),
    agentEvidence: text("agent_evidence"),
    url: text("url"),
    metadata: text("metadata"),
    seenAt: integer("seen_at").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (table) => [
    unique().on(table.accountId, table.externalId),
    unique().on(table.repositoryId, table.number),
    index("code_changes_by_status").on(table.repositoryId, table.status, desc(table.externalUpdatedAt)),
    index("code_changes_by_author").on(table.authorIdentityId, table.externalCreatedAt),
    index("code_changes_by_merger").on(table.mergedByIdentityId),
    index("code_changes_by_agent")
      .on(table.accountId, table.agent, table.externalCreatedAt)
      .where(sql`agent IS NOT NULL`),
    index("code_changes_by_merged").on(table.accountId, table.mergedAt).where(sql`merged_at IS NOT NULL`),
    index("code_changes_by_merge_revision")
      .on(table.repositoryId, table.mergeRevisionExternalId)
      .where(sql`merge_revision_external_id IS NOT NULL`),
    check("code_changes_agent_evidence_json", sql`"agent_evidence" IS NULL OR json_valid("agent_evidence")`),
    check("code_changes_metadata_json", sql`"metadata" IS NULL OR json_valid("metadata")`),
  ],
)

/** The files a change touches, as its last full read listed them. A child list: it reaches the account through its change. */
export const codeChangeFiles = sqliteTable(
  "code_change_files",
  {
    changeId: integer("change_id")
      .notNull()
      .references(() => codeChanges.id),
    path: text("path").notNull(),
    position: integer("position").notNull(),
    repositoryId: integer("repository_id")
      .notNull()
      .references(() => codeRepositories.id),
    oldPath: text("old_path"),
    status: text("status").notNull(),
    additions: integer("additions"),
    deletions: integer("deletions"),
    readAt: integer("read_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.changeId, table.path] }),
    index("code_change_files_by_path").on(table.repositoryId, table.path),
  ],
)

/** The revisions a change holds, and what carries each on the target once it lands. A child list: it reaches the account through its change. */
export const codeChangeRevisions = sqliteTable(
  "code_change_revisions",
  {
    changeId: integer("change_id")
      .notNull()
      .references(() => codeChanges.id),
    revisionExternalId: text("revision_external_id").notNull(),
    position: integer("position").notNull(),
    repositoryId: integer("repository_id")
      .notNull()
      .references(() => codeRepositories.id),
    revisionId: integer("revision_id").references(() => codeRevisions.id),
    landedExternalId: text("landed_external_id"),
    landedBy: text("landed_by"),
    readAt: integer("read_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.changeId, table.revisionExternalId] }),
    index("code_change_revisions_by_sha").on(table.repositoryId, table.revisionExternalId),
    index("code_change_revisions_by_landed")
      .on(table.repositoryId, table.landedExternalId)
      .where(sql`landed_external_id IS NOT NULL`),
    index("code_change_revisions_by_revision").on(table.revisionId),
  ],
)

/** A review of a change: an approval, a request for changes, a comment-only review; a Gerrit change message with its votes. */
export const codeReviews = sqliteTable(
  "code_reviews",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    changeId: integer("change_id")
      .notNull()
      .references(() => codeChanges.id),
    externalId: text("external_id").notNull(),
    authorIdentityId: integer("author_identity_id").references(() => codeIdentities.id),
    status: text("status").notNull(),
    body: text("body"),
    normalizedText: text("normalized_text").notNull(),
    revisionExternalId: text("revision_external_id"),
    submittedAt: integer("submitted_at"),
    url: text("url"),
    metadata: text("metadata"),
    seenAt: integer("seen_at").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (table) => [
    unique().on(table.accountId, table.externalId),
    index("code_reviews_by_change").on(table.changeId, table.submittedAt),
    index("code_reviews_by_author").on(table.authorIdentityId, table.submittedAt),
    check("code_reviews_metadata_json", sql`"metadata" IS NULL OR json_valid("metadata")`),
  ],
)

/** A comment on a change (conversation or line), a revision or a release. A line comment submitted with a review points at it by `review_id`; a review is never a parent. */
export const codeComments = sqliteTable(
  "code_comments",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    repositoryId: integer("repository_id")
      .notNull()
      .references(() => codeRepositories.id),
    kind: text("kind").notNull(),
    externalId: text("external_id").notNull(),
    commentableType: text("commentable_type").notNull(),
    commentableExternalId: text("commentable_external_id").notNull(),
    commentableId: integer("commentable_id"),
    reviewId: integer("review_id").references(() => codeReviews.id),
    threadExternalId: text("thread_external_id"),
    replyToExternalId: text("reply_to_external_id"),
    authorIdentityId: integer("author_identity_id").references(() => codeIdentities.id),
    body: text("body").notNull(),
    normalizedText: text("normalized_text").notNull(),
    path: text("path"),
    side: text("side"),
    line: integer("line"),
    startLine: integer("start_line"),
    originalLine: integer("original_line"),
    revisionExternalId: text("revision_external_id"),
    originalRevisionExternalId: text("original_revision_external_id"),
    outdated: integer("outdated"),
    url: text("url"),
    externalCreatedAt: integer("external_created_at").notNull(),
    externalUpdatedAt: integer("external_updated_at"),
    metadata: text("metadata"),
    seenAt: integer("seen_at").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (table) => [
    unique().on(table.accountId, table.kind, table.externalId),
    index("code_comments_by_parent").on(table.commentableType, table.commentableId, table.externalCreatedAt),
    index("code_comments_unresolved")
      .on(table.accountId, table.commentableType, table.commentableExternalId)
      .where(sql`commentable_id IS NULL`),
    index("code_comments_by_repository").on(table.repositoryId, table.externalCreatedAt),
    index("code_comments_by_path")
      .on(table.repositoryId, table.path, table.externalCreatedAt)
      .where(sql`path IS NOT NULL`),
    index("code_comments_by_review").on(table.reviewId),
    index("code_comments_by_author").on(table.authorIdentityId, table.externalCreatedAt),
    check("code_comments_metadata_json", sql`"metadata" IS NULL OR json_valid("metadata")`),
  ],
)

/** A published release of a repository; drafts are not stored. Its revisions are `contains` relations. */
export const codeReleases = sqliteTable(
  "code_releases",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    repositoryId: integer("repository_id")
      .notNull()
      .references(() => codeRepositories.id),
    externalId: text("external_id").notNull(),
    tagName: text("tag_name").notNull(),
    name: text("name"),
    body: text("body"),
    normalizedText: text("normalized_text").notNull(),
    targetRevisionExternalId: text("target_revision_external_id"),
    authorIdentityId: integer("author_identity_id").references(() => codeIdentities.id),
    prerelease: integer("prerelease").notNull().default(0),
    publishedAt: integer("published_at"),
    externalCreatedAt: integer("external_created_at"),
    revisionsStatus: text("revisions_status").notNull().default("none"),
    url: text("url"),
    metadata: text("metadata"),
    seenAt: integer("seen_at").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (table) => [
    unique().on(table.accountId, table.externalId),
    unique().on(table.repositoryId, table.tagName),
    index("code_releases_by_time").on(table.repositoryId, desc(table.publishedAt)),
    index("code_releases_by_author").on(table.authorIdentityId),
    check("code_releases_metadata_json", sql`"metadata" IS NULL OR json_valid("metadata")`),
  ],
)

/** A code host's own facts between two things, rewritten by every sync: a change closes an issue, a release contains a revision, a revision reverts another. Each says how it was made. */
export const codeRelations = sqliteTable(
  "code_relations",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    kind: text("kind").notNull(),
    fromType: text("from_type").notNull(),
    fromId: integer("from_id").notNull(),
    toType: text("to_type").notNull(),
    targetExternalRef: text("target_external_ref").notNull(),
    toId: integer("to_id"),
    method: text("method").notNull(),
    confidence: real("confidence").notNull(),
    author: text("author").notNull(),
    evidence: text("evidence"),
    externalCreatedAt: integer("external_created_at"),
    seenAt: integer("seen_at").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (table) => [
    unique().on(table.fromType, table.fromId, table.kind, table.toType, table.targetExternalRef),
    index("code_relations_by_account").on(table.accountId),
    index("code_relations_by_target").on(table.toType, table.toId, table.kind),
    index("code_relations_unresolved")
      .on(table.accountId, table.toType, table.targetExternalRef)
      .where(sql`to_id IS NULL`),
  ],
)

/** What the code sync must still read, one row per task, so a budget stop loses nothing; drained oldest first per priority across all the account's repositories. */
export const codeSyncQueue = sqliteTable(
  "code_sync_queue",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    repositoryId: integer("repository_id")
      .notNull()
      .references(() => codeRepositories.id),
    task: text("task").notNull(),
    externalId: text("external_id").notNull(),
    priority: integer("priority").notNull(),
    part: text("part"),
    page: text("page"),
    partStartedAt: integer("part_started_at"),
    resets: integer("resets").notNull().default(0),
    orderAt: integer("order_at"),
    attempts: integer("attempts").notNull().default(0),
    givenUpAt: integer("given_up_at"),
    error: text("error"),
    queuedAt: integer("queued_at").notNull(),
  },
  (table) => [
    unique().on(table.accountId, table.repositoryId, table.task, table.externalId),
    index("code_sync_queue_next")
      .on(table.accountId, table.priority, desc(table.orderAt), table.id)
      .where(sql`given_up_at IS NULL`),
    index("code_sync_queue_by_repository").on(table.repositoryId),
  ],
)

/** Code texts and tracker items waiting to be read for mentions, drained by `id`: their own queue, so a backlog of commit messages never holds back `mention_pending`. */
export const codeMentionPending = sqliteTable(
  "code_mention_pending",
  {
    id: integer("id").primaryKey(),
    sourceType: text("source_type").notNull(),
    sourceId: integer("source_id").notNull(),
  },
  (table) => [unique().on(table.sourceType, table.sourceId)],
)

/** A site or a social account a content account publishes on. */
export const contentChannels = sqliteTable(
  "content_channels",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    externalId: text("external_id").notNull(),
    kind: text("kind").notNull(),
    network: text("network").notNull(),
    name: text("name").notNull(),
    url: text("url"),
    handle: text("handle"),
    deletedAt: integer("deleted_at"),
    syncedAt: integer("synced_at").notNull(),
  },
  (table) => [unique().on(table.accountId, table.externalId)],
)

export const contentAuthors = sqliteTable(
  "content_authors",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    externalId: text("external_id").notNull(),
    name: text("name").notNull(),
    email: text("email"),
    data: text("data").notNull(),
    sourceUpdatedAt: integer("source_updated_at"),
    deletedAt: integer("deleted_at"),
    syncedAt: integer("synced_at").notNull(),
  },
  (table) => [
    unique().on(table.accountId, table.externalId),
    check("content_authors_data_json", sql`"data" IS NULL OR json_valid("data")`),
  ],
)

export const contentTerms = sqliteTable(
  "content_terms",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    externalId: text("external_id").notNull(),
    kind: text("kind").notNull(),
    name: text("name").notNull(),
    slug: text("slug"),
    parentId: text("parent_id"),
    tagId: integer("tag_id").references(() => canonicalTags.id),
    data: text("data").notNull(),
    sourceUpdatedAt: integer("source_updated_at"),
    deletedAt: integer("deleted_at"),
    syncedAt: integer("synced_at").notNull(),
  },
  (table) => [
    unique().on(table.accountId, table.externalId),
    index("content_terms_by_tag_id").on(table.tagId),
    check("content_terms_data_json", sql`"data" IS NULL OR json_valid("data")`),
  ],
)

/** A post or page of a blog, or a social post, with its text as Markdown; the rest of the record is `data`. */
export const contentPosts = sqliteTable(
  "content_posts",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    externalId: text("external_id").notNull(),
    channelId: text("channel_id"),
    type: text("type").notNull(),
    title: text("title"),
    titleFolded: text("title_folded").notNull(),
    body: text("body"),
    contentHash: text("content_hash").notNull(),
    status: text("status").notNull(),
    publishedAt: integer("published_at"),
    scheduledFor: integer("scheduled_for"),
    sourceCreatedAt: integer("source_created_at"),
    sourceUpdatedAt: integer("source_updated_at"),
    version: text("version"),
    normalizedText: text("normalized_text").notNull(),
    data: text("data").notNull(),
    deletedAt: integer("deleted_at"),
    syncedAt: integer("synced_at").notNull(),
  },
  (table) => [
    unique().on(table.accountId, table.externalId),
    index("content_posts_by_account_id_status").on(table.accountId, table.status),
    index("content_posts_by_account_id_published_at").on(table.accountId, table.publishedAt),
    check("content_posts_data_json", sql`"data" IS NULL OR json_valid("data")`),
  ],
)

/** What a sync or a write replaced in a post, and a post the source deleted, kept before the change. */
export const contentPostRevisions = sqliteTable(
  "content_post_revisions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    postId: integer("post_id")
      .notNull()
      .references(() => contentPosts.id),
    title: text("title"),
    body: text("body"),
    status: text("status").notNull(),
    contentHash: text("content_hash").notNull(),
    version: text("version"),
    reason: text("reason").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [index("content_post_revisions_by_post_id_created_at").on(table.postId, table.createdAt)],
)

/** One reading of a post's numbers; each reading is a new row. */
export const contentMetrics = sqliteTable(
  "content_metrics",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    postId: integer("post_id")
      .notNull()
      .references(() => contentPosts.id),
    at: integer("at").notNull(),
    views: integer("views"),
    reactions: integer("reactions"),
    comments: integer("comments"),
    shares: integer("shares"),
    clicks: integer("clicks"),
    raw: text("raw"),
  },
  (table) => [
    index("content_metrics_by_post_id_at").on(table.postId, table.at),
    check("content_metrics_raw_json", sql`"raw" IS NULL OR json_valid("raw")`),
  ],
)

/** Settings of the store file itself, shared by every profile, tg and MAX — unlike a profile's config file. */
export const storeSettings = sqliteTable("store_settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  at: integer("at").notNull(),
})
