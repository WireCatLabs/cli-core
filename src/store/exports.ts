export { BUSINESS_KINDS, type BusinessKind } from "../domain/business.js"
export type { CounterField, CounterObservations, CounterState } from "../domain/counters.js"
export type { RetentionOptions } from "../domain/retention.js"
export type { AccountAccounts, AccountGroupChange, AccountsStore } from "./accounts.js"
export type { AccountAttachments, AttachmentsStore } from "./attachments.js"
export type { ChatsStore, LeftChat, LeftChats } from "./chats.js"
export type { ConversationsStore } from "./conversations.js"
export type { AccountCounters, CountersStore } from "./counters.js"
export type { AccountMentions, MentionsStore } from "./mentions.js"
export type { AccountMessages, MessagesStore } from "./messages.js"
export type { AccountPeople, PeopleStore } from "./people.js"
export { registerProvider } from "./providers.js"
export type { QueriesStore } from "./queries.js"
export type { RosterStore } from "./roster.js"
export { indexAfterSync, type NotIndexed, type SearchIndexStore, type SearchUpkeep } from "./search-index.js"
export type { SearchesStore } from "./searches.js"
export { accountGroupsOf } from "./sqlite/account-groups.js"
export type { AdminStoreRequest, AdminStoreResult } from "./sqlite/admin-statistics.js"
export {
  type AttachmentTextEntry,
  type AttachmentView,
  attachmentColumns,
  type FileAttachment,
  resetAttachmentWords,
  type TextOrigin,
} from "./sqlite/attachment-texts.js"
export { pendingNormalization } from "./sqlite/backfill.js"
export type { BaseScope, BaseSet, BaseStagesStore, StageMapping } from "./sqlite/base-stages.js"
export {
  BUSINESS_FIND_MAX,
  type BusinessHit,
  type BusinessSearch,
  type BusinessSearchStore,
  type BusinessSource,
  businessHitTime,
  type TaskHit,
} from "./sqlite/business-search.js"
export type { ChatActivityCount } from "./sqlite/chat-activity-counts.js"
export type { ChatRekey, ChatRekeys } from "./sqlite/chat-rekey.js"
export { CHAT_COLUMNS, TRACKED_CHAT_COLUMNS, titlePart } from "./sqlite/chats.js"
export { storeClients } from "./sqlite/clients.js"
export type {
  CodeChangeFilter,
  CodeHistoryReach,
  CodeHit,
  CodeListedChange,
  CodeListedRelease,
  CodeListedRevision,
  CodeListPage,
  CodeReleaseFilter,
  CodeRevisionFilter,
  CodeSearch,
  CodeWindow,
} from "./sqlite/code.js"
export {
  CHAT_LIST_KEY,
  type ChatCompleteness,
  type ChatCoverage,
  fetchedKey,
  historyStartKey,
} from "./sqlite/completeness.js"
export {
  type ContentFilter,
  type ContentHit,
  type ContentItem,
  type ContentNearest,
  type ContentPerson,
  type ContentRevision,
  type ContentSearch,
  type ContentStore,
  contentHashOf,
  type RevisionReason,
  resetContentPostWords,
} from "./sqlite/content.js"
export { CONVERSATION_COLUMNS } from "./sqlite/conversations.js"
export { type CopyViewer, seenBy } from "./sqlite/copy-viewer.js"
export type { CounterTarget } from "./sqlite/counters.js"
export type { CrmActivityChunks, CrmActivityNearest } from "./sqlite/crm.js"
export {
  type CrmFileHit,
  type CrmFileRow,
  type CrmFileSearch,
  type CrmFileStore,
  resetCrmFileWords,
} from "./sqlite/crm-files.js"
export {
  CRM_FILE_LIMITS,
  type CrmFileLimit,
  type CrmFileLimits,
  crmSettingsOf,
  parseCrmSetting,
  parseCrmSettingValue,
  saveCrmSetting,
} from "./sqlite/crm-settings.js"
export {
  type EmailMarks,
  MAIL_AGENDA_COLUMNS,
  type MarkedEmail,
  type NewestEmail,
  type ThreadActivity,
} from "./sqlite/email-activity.js"
export { messageOfEmail, threadConversation } from "./sqlite/emails.js"
export {
  ENRICHMENT_SUBJECTS,
  type EnrichmentCandidate,
  type EnrichmentCounts,
  type EnrichmentNarrowing,
  type EnrichmentStore,
  type EnrichmentSubject,
  type SavedEnrichment,
} from "./sqlite/enrichments.js"
export { orphanPointers } from "./sqlite/entity-types.js"
export { involvementStoreOver } from "./sqlite/involvements.js"
export type { LaterIndex, LaterRow } from "./sqlite/later.js"
export type {
  MeetingContextReadCapabilities,
  MeetingReadCapabilities,
  TranscriptContextInput,
  TranscriptContextPage,
} from "./sqlite/meeting-reads.js"
export type { MeetingVectors } from "./sqlite/meeting-vectors.js"
export type { Author } from "./sqlite/memories.js"
export { OTHER_SOURCES, type OtherSource, type SourceMention } from "./sqlite/mention-sources.js"
export {
  MENTION_QUERY,
  MENTION_STATUSES,
  type MentionDecision,
  type MentionStatus,
  type MentionsRebuild,
  type MentionsState,
  type StoredMention,
  type StoredPlace,
} from "./sqlite/mentions.js"
export { drainNoteIndex, noteIndexState, resetNoteIndex } from "./sqlite/note-index.js"
export type { Link as ThingLink } from "./sqlite/notes.js"
export { openSqlite } from "./sqlite/open.js"
export {
  DEFAULT_OWNER_LANGUAGES,
  ownerLanguages,
  parseOwnerLanguages,
  savedOwnerLanguages,
  saveOwnerLanguages,
} from "./sqlite/owner-languages.js"
export { mergeId, type PersonMerge, parseMergeId } from "./sqlite/person-merges.js"
export type {
  PersonPreparationRead,
  PreparationFact,
  PreparationNote,
  PreparationTask,
} from "./sqlite/person-preparation.js"
export { savedPhoneCountries, saveStorePhoneCountries } from "./sqlite/phone-countries.js"
export type { PrivateContact, PrivateContactNote } from "./sqlite/private-people.js"
export type { ProposedAction } from "./sqlite/proposed-actions.js"
export { type ColumnMap, foldedWords, queryFilter, type Where } from "./sqlite/query-filter.js"
export type { RankedEvidence, RankingEvidenceItem, RankingEvidenceRequest } from "./sqlite/ranking-evidence.js"
export type { RankedStoreFound, RankedStoreRow, RankingRequest } from "./sqlite/rankings.js"
export { AGENDA_COLUMNS } from "./sqlite/reads.js"
export type { ChunkedRecordKind, NearestRecord, RecordToEmbed } from "./sqlite/record-chunks.js"
export type { RetentionResult } from "./sqlite/retention.js"
export type {
  MemberCount,
  MemberStay,
  ProfileRevision,
  RosterChange,
  RosterRead,
  TrackedChat,
} from "./sqlite/roster.js"
export { fillSearchIndex, resetSearchIndex, searchIndexState } from "./sqlite/search-index.js"
export type { SearchCommand, SearchRecord, StoredSearch } from "./sqlite/searches.js"
export {
  type StemsState,
  savedStemmers,
  stemmerCache,
  stemmersOrigin,
  stemsState,
} from "./sqlite/stems.js"
export { fillStems, resetStems } from "./sqlite/stems-fill.js"
export { rowCounts, storeContents } from "./sqlite/store-contents.js"
export type { StoredTag, TagFilter, TagTarget, TaskTagTarget } from "./sqlite/tags.js"
export { savedTaskCategories } from "./sqlite/task-category-settings.js"
export { DEFAULT_AGENT_CLOSE, savedAgentClose } from "./sqlite/task-close.js"
export { DEFAULT_FIRST_PASS_PER_CHAT, firstPassPerChatOf, savedFirstPassPerChat } from "./sqlite/task-first-pass.js"
export { inboxKey } from "./sqlite/tasks.js"
export { storedTemplateBodies, type TemplateAddress } from "./sqlite/templates.js"
export { THREAD_COLUMNS } from "./sqlite/thread-columns.js"
export {
  resetTrackerItemWords,
  type TrackerFilter,
  type TrackerHit,
  type TrackerItem,
  type TrackerNearest,
  type TrackerPerson,
  type TrackerSearch,
  type TrackerStore,
} from "./sqlite/tracker.js"
export { dropAllUnusedVectors, vectorIndexCounts } from "./sqlite/vector-index.js"
export { fillSourceTerms, type MatchPlace, type ScoredHit, type SourceTermsCursor } from "./sqlite/words.js"
export type { TaskDetails } from "./sqlite/work-tasks.js"
export type { SyncStore } from "./sync.js"
export type { TagsStore } from "./tags.js"
export type {
  AccountKey,
  AccountMessageFilter,
  AgentAnswer,
  BatchMessage,
  ChatActivity,
  ChatStats,
  ConversationBuild,
  ConversationHit,
  ConversationSummary,
  DeletionScope,
  Delta,
  IdentityRef,
  IngestedVia,
  LinkBatch,
  LinkedIdentity,
  LinkOptions,
  MessageFilter,
  PersonFacts,
  PersonRecord,
  PictureInput,
  Range,
  SenderChatStats,
  StoredAccount,
  StoredChatFilter,
  StoredHit,
  StoredLink,
  StoredReadiness,
  TaskAnalysisMark,
  TaskAnalysisMarkWrite,
  UnlinkOptions,
} from "./types.js"
export type { AccountVectors, VectorsStore } from "./vectors.js"
