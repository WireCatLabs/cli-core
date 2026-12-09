# Store writes and how long they hold the lock

Every write transaction in `src/` (`write`, `writeBatch`, `beginImmediate`, `rehearse` and raw `BEGIN`), read on
2026-12-07 for the bounded write lock fix ([ARCHITECTURE.md](ARCHITECTURE.md), "A write's work never grows with the
store"). Another process waits 5 s for the lock, so no routine write may hold it for a time that grows with the store.
Line numbers are those of that day's branch.

Classes:

- **key**: every statement touches rows by key or a small fixed set.
- **page**: bounded by a batch constant, a `LIMIT`, a byte budget, or an input list the caller pages.
- **one-off**: migrations, maintenance, repair, import, account purge and other commands the owner runs.
- **UNBOUNDED**: a routine path (sync, embed, upkeep, search, open, timer) reads or changes rows in proportion to an
  account or a table. Each of these is open work.
- **UNSURE**: bounded by something not checked here (a caller's list size, an index, a trigger that fires rarely).

The rows were classified by reading the SQL and the helpers, not by measuring; a claim that an index is missing is
inferred from the SQL. `src/store/write-budget.test.ts` measures the paths fixed so far.

Counts: key 184, page 103, one-off 67, UNSURE 50, UNBOUNDED 36.

file:line | function or method | class | why
--- | --- | --- | ---
cli/messenger/store-maintenance-command.ts:925 | quiesce (raw BEGIN IMMEDIATE) | one-off | probe: takes lock, runs no statement, ROLLBACK; store reset/restore
notifications/after-command.ts:51 | takeNewEvents | page | events read with limit 1000, one settings upsert
store/accounts.ts:89 | saveAccount | UNSURE | key upsert, but a scope change fires involvement_account_scope INSERT..SELECT over account messages
store/accounts.ts:102 | purge | one-off | account purge deletes every row of the account (sqlite/account-purge.ts:41)
store/accounts.ts:117 | setScope | one-off | owner command; UPDATE chunks and INSERT..SELECT index_pending by account_id (sqlite/accounts.ts:108,121)
store/accounts.ts:119 | setOrganization | one-off | owner command; calls setAccountScope
store/accounts.ts:120 | setPath | key | one account row, json_set on settings
store/accounts.ts:124 | saveProfile | key | one store_settings row
store/accounts.ts:125 | forgetProfile | key | one store_settings row
store/accounts.ts:128 | saveAccountGroup | key | one store_settings row
store/accounts.ts:135 | renameAccountGroup | key | one store_settings row
store/accounts.ts:145 | changeAccountGroups | key | one store_settings row
store/attachments.ts:55 | keepDownloads | page | attachments of one message, by position
store/attachments.ts:65 | keepProviderRefs | page | attachments of one message, by position
store/attachments.ts:94 | keepAttachmentText | key | UPDATE attachments WHERE id
store/chats.ts:115 | saveChats | page | upsert per chat of the caller's list, by (account, external_id)
store/chats.ts:142 | setChatScope | one-off | owner command; chat scope triggers insert all chat messages into involvement_pending, update chunks
store/chats.ts:156 | markChatsLeft | UNSURE | UPDATE chats WHERE account_id AND NOT in json list scans all account chats
store/chats.ts:167 | rejoinChats | UNSURE | UPDATE chats WHERE account_id AND membership_state left AND in list; account chats
store/chats.ts:175 | rekeyChat | UNBOUNDED | rename scans tasks, task_pairs, links; merge moves all messages
store/chats.ts:184 | rekeyChats | UNBOUNDED | loop of rekeyChat; lockMs checked only between pairs
store/chats.ts:191 | leftChats | one-off | owner command; count(*) of messages of left chats, clear purges them
store/chats.ts:233 | recordHistorySkips | page | per chat of the skips map, row by key
store/chats.ts:240 | setHistoryIncluded | key | one chat row
store/chats.ts:277 | saveChatMetadata | key | one chat row
store/chats.ts:279 | replaceAutoTags | key | one chat's tag rows and a few claims
store/conversations.ts:190 | saveAnswers | page | one batch window of messages plus BATCH_CONTEXT
store/conversations.ts:200 | clearAnswers | one-off | owner command; DELETE message_links of a whole chat
store/counters.ts:45 | updateCounterObservations | key | one message, few counter rows
store/health.ts:154 | searchIndexHealth (raw BEGIN) | one-off | FTS5 integrity-check per index under write lock; `store check --deep`; grows with index size
store/mentions.ts:85 | confirmMention | one-off | owner command; UPDATE mentions WHERE kind AND value, all occurrences
store/mentions.ts:91 | rejectMention | one-off | owner command; decide() updates all mentions of the value or chat
store/messages.ts:176 | saveMessages | page | caller's message page, upserts by key
store/messages.ts:230 | markDeleted | page | caller's id list, each by (account, external_id) index
store/messages.ts:241 | saveReactions | key | one message
store/messages.ts:257 | saveStar | key | one message
store/messages.ts:268 | saveDelivery | key | one message
store/messages.ts:275 | saveReaction | key | one reaction row, one message
store/messages.ts:288 | saveVote | key | one vote row, one message
store/messages.ts:315 | keepTranscript | key | one transcript row
store/migrations.ts:171 | recordMigrated (SAVEPOINT) | key | one system_events insert inside the migration transaction
store/migrations.ts:248 | migrateLocked (beginImmediate) | one-off | all pending migrations in one transaction; table-copy rebuilds grow with whole tables
store/migrations.ts:248 | migrateLocked | one-off | schema migrations and rebuilds; grow with table sizes
store/people.ts:316 | savePeople | UNSURE | caller's list; joinByAddress may merge and rescan all identities (person-resolution.ts:13)
store/people.ts:320 | saveAddressBook | one-off | owner contacts sync; whole list, UPDATE account_identities by account_id
store/people.ts:355 | setContactAlias | key | one alias row
store/people.ts:358 | addContactNote | key | one note row
store/people.ts:362 | editContactNote | key | one note and revision row
store/people.ts:365 | removeContactNote | key | one note and its revisions
store/people.ts:380 | add | key | one INSERT into persons
store/people.ts:400 | linkIdentities | one-off | owner command; merge moves identities of a person, resolvePersonLinks may scan
store/people.ts:403 | unlinkIdentity | one-off | owner command; one identity moved
store/people.ts:406 | rekeyIdentities | UNBOUNDED | proposed_actions scan per rename; merge UPDATEs all rows pointing at identity
store/people.ts:415 | undoMerge | one-off | owner command; identities of one merge
store/people.ts:416 | split | one-off | owner command; chosen identities
store/people.ts:432 | keep | one-off | owner command; person-level, reads test-data state
store/people.ts:433 | markTestData | one-off | owner command; person-level
store/people.ts:434 | erase | one-off | owner erase of a person and what points at them
store/recover.ts:317 | placeLostRows (raw BEGIN) | one-off | runs on the .recovering copy file, not the live store; loops lost_and_found rows
store/refill.ts:32 | forgetCoverageSince (raw BEGIN) | one-off | on recovered copy; loops every chat with ranges, per-chat max() over messages
store/repair.ts:279 | repairStore (raw BEGIN IMMEDIATE) | one-off | rebuild = INSERT SELECT copy of whole tables; store repair
store/roster.ts:59 | saveMembers | UNSURE | whole member list of one chat in one write; callers outside core
store/roster.ts:68 | saveRoster | UNBOUNDED | loops all members plus all open stays of the chat
store/roster.ts:95 | saveChatEvents | page | caller's event list, rows by key
store/roster.ts:113 | trackMembers | key | one chat row
store/searches.ts:27 | recordSearch | page | one upsert, prune scans unnamed searches capped at 1000
store/searches.ts:30 | saveSearch | key | one searches row
store/searches.ts:40 | deleteSearch | key | one searches row
store/searches.ts:45 | clearSearchHistory | page | deletes unnamed searches, table capped at HISTORY_KEPT 1000
store/search-index.ts:151 | saveStemmers | key | one store_settings row
store/sqlite/added-sources.ts:402 | removeAddedSource | key | one document and its file rows by document_id
store/sqlite/added-sources.ts:424 | saveAddedSource | UNSURE | owner add; duplicateOf filters documents by content_hash, no index seen
store/sqlite/agent-links.ts:110 | agentLink | UNBOUNDED | reads all phone and email identities and all identity_links in the write
store/sqlite/attachment-texts.ts:150 | resetAttachmentWords | one-off | store rebuild; rewrites every attachment text and the word index
store/sqlite/backfill.ts:32 | backfillNormalized | page | LIMIT 5000 rows per write, no byte budget
store/sqlite/base-stages.ts:183 | ensure (adopt/make base pipeline) | key | one pipeline plus its few stages; suggestBaseStages loops pipelines of one kind
store/sqlite/base-stages.ts:419 | baseSet.add | key | one stage insert, reorder of a set capped by MAX_BASE_STAGES
store/sqlite/base-stages.ts:442 | baseSet.rename | key | single UPDATE by stage id
store/sqlite/base-stages.ts:454 | baseSet.move | key | reorders one base set's few stages
store/sqlite/base-stages.ts:467 | baseSet.remove | one-off | owner command; count(*) of deals/leads in the stage grows
store/sqlite/base-stages.ts:511 | baseSet.map | key | one stage UPDATE by id
store/sqlite/base-stages.ts:530 | baseSet.confirm | page | UPDATE per unconfirmed stage of a few pipelines; stage count small
store/sqlite/bot-tokens.ts:45 | maskStoredBotTokens | UNSURE | one write updates every token-bearing message since last open, no cap
store/sqlite/business-contracts.ts:250 | contracts.add | key | one INSERT plus evidence
store/sqlite/business-contracts.ts:343 | contracts.update | key | single UPDATE by id
store/sqlite/calendar.ts:733 | saveCalendars | page | upsert of one account's calendar list
store/sqlite/calendar.ts:740 | setCalendarSynced | key | one UPDATE by id
store/sqlite/calendar.ts:747 | forgetCalendar | one-off | owner removes calendar; deletes all its entries, events, chunks
store/sqlite/calendar.ts:758 | saveEntries | page | provider page of entries; occurrences of a series per entry
store/sqlite/calendar.ts:760 | removeEntries | page | caller's id list, cancel loop per row
store/sqlite/calendar.ts:762 | markUnseen | UNBOUNDED | selects/updates all unseen entries in window; dry-run counts whole window under lock
store/sqlite/calendar.ts:798 | restoreUnseen | page | RESTORE_BATCH per write with letWaitersIn
store/sqlite/calendar.ts:820 | saveSlots | page | sync batches by BATCH_SERIES and BATCH_SLOTS
store/sqlite/calendar.ts:850 | setCursor | key | one sync_cursors upsert
store/sqlite/calendar.ts:916 | linkEntry | key | one entry and its event
store/sqlite/calendar.ts:927 | unlinkEntry | key | one entry UPDATE plus one log row
store/sqlite/calendar.ts:950 | resolveReview | key | one review, one entity
store/sqlite/catalog.ts:183 | catalog.upsert | page | caller pages 200 files (ingestion.ts:61)
store/sqlite/catalog.ts:255 | catalog.reconcile | UNBOUNDED | UPDATE of all account catalog docs not in the full listed ids
store/sqlite/chat-rekey.ts:340 | rekeyChats (per pair, nested savepoint) | UNBOUNDED | one chat merge moves all its messages; renameText scans tasks, links
store/sqlite/code.ts:429 | writing helper | page | wrapper; per-method rows below
store/sqlite/code.ts:517 | code.save | page | one provider page of records plus their parts
store/sqlite/code.ts:526 | code.savePart | page | one page of one change's part
store/sqlite/code.ts:528 | code.saveFiles | page | one page of one revision's files
store/sqlite/code.ts:530 | code.queue | key | one queue row insert
store/sqlite/code.ts:534 | code.dropCoveredFiles | key | EXISTS probes then delete one queue row
store/sqlite/code.ts:536 | code.saveWalk | page | one page of revisions for one walk
store/sqlite/code.ts:538 | code.walkGone | key | one queue row plus boundary UPDATE on edges to one parent
store/sqlite/code.ts:540 | code.floor | one-off | owner sets floor; UPDATE all boundary edges of repository
store/sqlite/code.ts:542 | code.finishRound | UNBOUNDED | OPEN_EDGES NOT EXISTS sweep and writeGenerations over all ungenerated revisions
store/sqlite/code.ts:554 | code.removeChange | key | UPDATE and DELETE by external id
store/sqlite/code.ts:556 | code.queueReviews | UNBOUNDED | count(*) over all due open changes of account with NOT EXISTS
store/sqlite/code.ts:558 | code.rescanQueue | one-off | owner rescan; UPDATE all queue rows of account
store/sqlite/code.ts:582 | code.failQueued | key | one queue row by id
store/sqlite/code.ts:586 | code.dropQueued | key | one queue row by id
store/sqlite/code.ts:590 | code.markListed | page | caller's listed ids per page, one UPDATE each
store/sqlite/code.ts:592 | code.sweepUnlisted | UNBOUNDED | UPDATE all rows of repository with seen_at < started
store/sqlite/code.ts:599 | code.markGone | page | caller's confirmed ids, limited by unlistedIds limit
store/sqlite/code.ts:605 | code.setStatus | key | one repository row
store/sqlite/content-chunks.ts:120 | refreshContentChunks backfill | page | backfillByBytes, WRITE_TEXT_BYTES budget
store/sqlite/content-chunks.ts:182 | contentChunksToEmbed re-cut | page | stale owners at most limit (embed batch), no byte budget
store/sqlite/content.ts:197 | resetContentPostWords | one-off | store rebuild; rewrites all posts and the word index
store/sqlite/content.ts:329 | content.save | page | caller's record page (sync page)
store/sqlite/content.ts:518 | saveChannels | page | channel list of one account
store/sqlite/content.ts:559 | markDeleted | key | one row, its tags and chunks
store/sqlite/content.ts:615 | saveMetrics | page | caller's metrics list, one insert each
store/sqlite/conversations.ts:98 | inTurns (replaceConversations) | UNBOUNDED | once() step updates all agent links of chat, deletes old-build chunks
store/sqlite/crm-activities.ts:179 | activities.save | page | provider page of activities
store/sqlite/crm-activities.ts:252 | activities.remove | page | REMOVE_BATCH ids per write
store/sqlite/crm-activity-chunks.ts:166 | refreshCrmActivityChunks backfill | page | backfillByBytes byte budget
store/sqlite/crm-activity-chunks.ts:230 | crmActivityChunksToEmbed re-cut | page | stale ids at most limit
store/sqlite/crm-contacts.ts:218 | removeCrmContacts | UNBOUNDED | one write removes every out-of-scope contact, person, link of account
store/sqlite/crm-files.ts:160 | resetCrmFileWords | one-off | store rebuild; all crm_files rows
store/sqlite/crm-files.ts:186 | crmFiles.save | key | one upsert
store/sqlite/crm-files.ts:326 | crmFiles.forgetFile | key | one UPDATE by account and external id
store/sqlite/crm-stage-entries.ts:78 | stageEntries.save | page | provider history page
store/sqlite/crm-stage-entries.ts:157 | stageEntries.handled | UNSURE | one write, one UPDATE per pending move id, no batch
store/sqlite/crm-stage-entries.ts:191 | stageEntries.expire | page | EXPIRE_BATCH per write
store/sqlite/crm.ts:282 | savePipelines | page | account's pipeline list, small config
store/sqlite/crm.ts:299 | saveFields | page | account's custom field list
store/sqlite/crm.ts:530 | retryPending | UNSURE | up to PENDING_MOST=5000 relations, each syncReportedIn, one write
store/sqlite/crm.ts:671 | saveItems | page | provider page of deals or leads
store/sqlite/crm.ts:690 | saveOrganizations | page | provider page of companies
store/sqlite/crm.ts:782 | saveCompanyTypes | UNBOUNDED | loops all typed companies of account, syncReportedIn each, one write
store/sqlite/crm.ts:896 | removeInBatches | page | REMOVE_BATCH per write
store/sqlite/crm.ts:946 | savePeople (relations) | page | provider page of contacts
store/sqlite/crm.ts:999 | saveUsers | UNSURE | whole user list and department edges in one write, no batch
store/sqlite/deals.ts:582 | addPipeline | key | one pipeline, at most MAX_STAGES stages
store/sqlite/deals.ts:634 | deals.add | key | one deal row, its people and evidence
store/sqlite/deals.ts:976 | deals.setProject | key | one UPDATE by id
store/sqlite/deals.ts:988 | deals.move | key | one UPDATE by id
store/sqlite/deals.ts:1005 | deals.close | key | one UPDATE by id
store/sqlite/decision-requests.ts:137 | decisions.create | key | few fixed actions
store/sqlite/decision-requests.ts:166 | decisions.take | key | token digest lookup, cancels siblings of one message
store/sqlite/decision-requests.ts:201 | decisions.cancelOpen | UNSURE | UPDATE of all open requests in scope; table TTL-bounded, small
store/sqlite/decision-requests.ts:211 | decisions.prune | UNSURE | DELETE with OR over expires/used/cancelled, no index; table TTL-bounded
store/sqlite/document-history.ts:233 | pruneDocumentHistory | one-off | owner prune; deletes all older revisions and changes of account
store/sqlite/document-pictures.ts:61 | savePicture | key | one document's picture chunk and vector
store/sqlite/document-pictures.ts:98 | removePicture | key | one document's picture chunk
store/sqlite/document-transfer/apply.ts:69 | applyTransfer | one-off | owner transfer; copies whole collection and annotations
store/sqlite/emails.ts:863 | mailStore.saveThread | UNSURE | one thread; settleSenders moves senders (~10 ms each), trigger mail_type_list_ai can clear a whole list's types
store/sqlite/emails.ts:872 | mailStore.saveThreads | UNSURE | sync slice SLICE_SIZE=50 threads; same trigger and settleSenders effects as saveThread
store/sqlite/emails.ts:961 | mailStore.setSenderScores | UNBOUNDED | one upsert plus identityOf per scored sender of the whole account, unpaged
store/sqlite/emails.ts:997 | mailStore.setMailboxes | UNBOUNDED | loops every message found in the listing (sync.ts:598,612), unpaged
store/sqlite/emails.ts:1020 | mailStore.setFlags | UNBOUNDED | one UPDATE per refreshed/labelled message of the whole listing (sync.ts:940), unpaged
store/sqlite/emails.ts:1022 | mailStore.backfillSentAt | page | UPDATE ... id IN (SELECT ... LIMIT ?), SENT_AT_BACKFILL_PER_RUN
store/sqlite/emails.ts:1025 | mailStore.setLocations | UNBOUNDED | DELETE stale uidvalidity plus locate() per UID of whole folder (sync.ts:764)
store/sqlite/emails.ts:1027 | mailStore.forgetLocations | UNBOUNDED | DELETE by uid list and per-email NOT EXISTS; list is all lost UIDs of a folder
store/sqlite/emails.ts:1029 | mailStore.markDeleted | UNBOUNDED | per gone email: drop chunks, vectors, locations, recount; list unpaged (sync.ts:581)
store/sqlite/emails.ts:1031 | mailStore.markRestored | UNSURE | unpaged externalIds loop plus recountEmailThread; no in-repo caller
store/sqlite/email-index.ts:162 | cutCurrently | one-off | version-gated re-cut; deletes all email chunks, queues all threads once
store/sqlite/email-index.ts:207 | drainEmailIndex queueThreads | page | QUEUE_THREADS=2000 per write
store/sqlite/email-index.ts:230 | drainEmailIndex attachments | page | ATTACHMENT_EMAILS=50 and withinBytes budget
store/sqlite/email-index.ts:248 | drainEmailIndex threads | UNSURE | 50 threads per write, thread text unbounded, no byte budget
store/sqlite/email-locations.ts:155 | markPartial | key | one email UPDATE by external id
store/sqlite/email-state.ts:170 | markInBatches (markOwnMail) | page | OWN_MAIL_BATCH ids per write, where re-checked under lock
store/sqlite/email-types.ts:137 | storeMailTypes rules reset | page | fixed here: 5,000 emails per write by id cursor, then the rules key
store/sqlite/email-types.ts:153 | storeMailTypes clear unchecked | page | UPDATE ... IN (UNCHECKED LIMIT 5000), loop per batch
store/sqlite/email-types.ts:161 | storeMailTypes type batch | page | SELECT LIMIT BATCH (5000) emails typed per write
store/sqlite/enrichments.ts:155 | enrichment.save | page | BATCH=20 records per call (services/enrichment.ts:23,305)
store/sqlite/enrichments.ts:170 | enrichment.clear | one-off | owner command (cli/enrichment-consents-command.ts:155); reads and deletes all enrichments
store/sqlite/events.ts:167 | linkMeeting | key | UPDATE meetings by id, one link event insert
store/sqlite/evidence-findings.ts:161 | findings.stage | UNSURE | json_extract scan of one actor's proposed_actions; findings per batch capped by validator only
store/sqlite/evidence-findings.ts:234 | findings.review | page | accept list max 16 findings, creates per accepted finding
store/sqlite/evidence-findings.ts:326 | findings.edit | key | one batch row by id, one finding re-validated
store/sqlite/facts.ts:259 | facts.add | key | INSERT by nextId (max(id) on PK) plus evidence links of input
store/sqlite/facts.ts:349 | facts.accept | key | UPDATE facts by id, supersedes by id
store/sqlite/facts.ts:354 | facts.acceptChecked | key | same accept body by id
store/sqlite/facts.ts:362 | facts.reverse | key | UPDATE facts by id, closeSourceReviews of one fact
store/sqlite/facts.ts:384 | facts.revoke | key | SELECT/UPDATE one fact by id
store/sqlite/facts.ts:435 | facts.reject | key | UPDATE one fact by id, decision metadata
store/sqlite/files.ts:272 | fillFiles | UNSURE | page of 500 docs on open, but a folder doc runs placeChildren (unindexed orphan scan, recursive)
store/sqlite/files.ts:422 | files.pin | key | SELECT/UPDATE by file and document id
store/sqlite/files.ts:433 | files.unpin | key | UPDATE documents by id
store/sqlite/finance.ts:490 | relined (invoice lines) | key | one invoice, lines capped by MAX_LINES
store/sqlite/finance.ts:535 | addInvoice | key | one invoice insert, lines capped by MAX_LINES
store/sqlite/finance.ts:638 | issueInvoice | key | UPDATE invoice by id, settle(id)
store/sqlite/finance.ts:653 | voidInvoice | key | dropAllocations of one invoice, UPDATE by id
store/sqlite/finance.ts:670 | addPayment | key | one payment insert plus caller-given allocations to named invoices
store/sqlite/finance.ts:758 | allocate | key | one allocation row, settle one invoice
store/sqlite/finance.ts:782 | unallocate | key | DELETE by payment_id and invoice_id, settle one invoice
store/sqlite/folded.ts:41 | fillFolded | page | SELECT LIMIT batch (2000) per write
store/sqlite/gone-chunks.ts:42 | dropGoneChunks | page | GONE_DROP_BATCH=500 chunks per write (already fixed)
store/sqlite/identity-proposals.ts:94 | openIdentityLink | UNSURE | without index arg, linkIndex reads all identity_link proposals with a pair lookup each
store/sqlite/identity-proposals.ts:201 | linkOrPropose | UNBOUNDED | routine mention/meeting path calls openIdentityLink with no index: reads every identity_link proposal
store/sqlite/identity-proposals.ts:521 | decideIdentityLink | one-off | owner decision; mergePerson moves a person's rows, settleLinks reads all proposed links
store/sqlite/identity-rekey.ts:240 | rekeyIdentities per pair | UNSURE | lockMs budget between pairs, but one pair moves all rows of the old identity
store/sqlite/identity-split-proposals.ts:149 | keepTogether (dismiss) | UNSURE | loops all proposed identity_split proposals with holder lookup each
store/sqlite/identity-split-proposals.ts:193 | proposeIdentitySplit | UNSURE | loops all proposed identity_split proposals with holder lookup each
store/sqlite/involvements.ts:57 | involvements.rebuild | one-off | INSERT...SELECT over all sources; recover and store-maintenance command only
store/sqlite/involvements.ts:70 | involvements.drain | page | drainInvolvementQueue capped at QUEUE_CAP=10,000
store/sqlite/join-keys.ts:19 | fillJoinKeys | page | SELECT LIMIT batch (2000) per write
store/sqlite/knowledge.ts:570 | addAnnotation | key | one notes insert
store/sqlite/knowledge.ts:613 | removeAnnotation | key | evidence links to one note, DELETE by id
store/sqlite/knowledge.ts:632 | addTags | key | caller's tag names on one thing, keyed taggings
store/sqlite/knowledge.ts:633 | addTags (subfolder) | key | caller's tag names, one link insert each
store/sqlite/knowledge.ts:652 | removeTags | key | caller's tag names on one thing
store/sqlite/knowledge.ts:664 | createTag | key | one canonical_tags insert
store/sqlite/knowledge.ts:667 | setMainTopic | key | UPDATE taggings of one thing
store/sqlite/knowledge.ts:722 | addProject | key | one project insert, alias/key probes by index
store/sqlite/knowledge.ts:753 | relate | key | one link insert/lookup by endpoints
store/sqlite/knowledge.ts:809 | removeRelation | key | one link by id
store/sqlite/log-pruning.ts:25 | pruneLogs agent_actions | page | DELETE id IN (... LIMIT 1000), indexed started_at
store/sqlite/log-pruning.ts:40 | pruneLogs bot_updates | page | ids read outside lock, 1000 per write
store/sqlite/log-pruning.ts:43 | pruneLogs final write | UNBOUNDED | notifications UPDATE/DELETE by age no LIMIT; system_events age scan and count(*) (capped 50k)
store/sqlite/mail-findings.ts:264 | wouldWrite (check) | UNBOUNDED | trial write runs targets -> namesOnRecord full scans of emails and email_recipients
store/sqlite/mail-findings.ts:504 | mailFindings.stage | UNBOUNDED | new_contact finding runs namesOnRecord: lower(from_address)= has no index, full scan
store/sqlite/mail-findings.ts:580 | mailFindings.review | page | accept list capped by batch findings, create per accepted finding
store/sqlite/mail-findings.ts:639 | mailFindings.edit | UNBOUNDED | targets(new_contact) runs namesOnRecord full scan of emails and recipients
store/sqlite/mail-rules.ts:131 | mailRules.remove | UNSURE | UPDATE emails SET mail_rule_id=NULL for every email the rule decided; no in-repo caller
store/sqlite/mail-rules.ts:153 | mailRules.assign | UNSURE | unpaged externalIds, 30,000 per UPDATE statement, all in one write; no in-repo caller
store/sqlite/mail-sorting.ts:402 | putBackInChunks (putBackChunk) | page | SETTLE_CHUNK=100 senders per write, LIMIT ? on identities
store/sqlite/mail-sorting.ts:580 | settleInChunks | page | slices identities by SETTLE_CHUNK=100 per write
store/sqlite/mail-sorting.ts:655 | mailSorting.add | UNBOUNDED | inScope() loads every in-scope email; clearRuleTypes UPDATE emails by type_signal, no limit
store/sqlite/mail-sorting.ts:694 | mailSorting.remove | UNBOUNDED | takeOut -> clearRuleTypes: UPDATE emails WHERE type_signal='rule:id' plus inScope scan
store/sqlite/mail-sorting.ts:705 | mailSorting.undo | UNBOUNDED | takeOut/applyRule: same inScope scan and emails UPDATE, unpaged
store/sqlite/mail-sorting.ts:729 | mailSorting.reset | UNBOUNDED | SELECT id FROM emails WHERE lower(from_address) IN (...) cannot use an index
store/sqlite/meetings.ts:636 | drainMeetingIndex | UNSURE | 500 queued rows per write, no byte budget; legacyBudget allows 64 MiB per row
store/sqlite/meetings.ts:761 | append (appendTranscripts) | page | one meeting's caller-supplied transcripts; series lookup by time window
store/sqlite/meetings.ts:950 | saveMeeting | page | one meeting payload (transcripts, chat, summaries) from the caller
store/sqlite/meetings.ts:1001 | reviewMeetingLink | key | one link_reviews upsert
store/sqlite/meeting-context-links.ts:48 | linkMeetingEvent | key | meeting and event by id, one UPDATE by PK
store/sqlite/meeting-context-links.ts:109 | linkParticipantPerson | page | at most 1000 target accounts; identity link by key
store/sqlite/meeting-findings.ts:161 | findings.stage | page | evidence budget 65536 bytes; held lookup by agent index plus json_extract
store/sqlite/meeting-findings.ts:214 | findings.review | page | accept at most 16; evidence snapshot capped at 65536 bytes
store/sqlite/meeting-findings.ts:278 | findings.edit | page | one batch; snapshot capped at 65536 bytes
store/sqlite/meeting-hit-index.ts:69 | indexSearch | page | withinBytes(WRITE_TEXT_BYTES), limit at most 1000; scans run outside lock
store/sqlite/meeting-languages.ts:28 | fillTranscriptLanguages | one-off | owner command; one PK UPDATE per transcript without language, all in one writeBatch
store/sqlite/meeting-projects.ts:86 | linkMeetingProject | key | meeting, project, link by key
store/sqlite/meeting-vectors.ts:236 | saveCurrent | page | at most 1000 vectors and 16 MiB per call
store/sqlite/meeting-vectors.ts:299 | rebuild (per transcript) | page | one transcript's chunks per writeBatch; limit at most 1000 read outside
store/sqlite/meeting-vectors.ts:332 | rebuild (orphans) | page | ORPHAN_BATCH=500 ids per DELETE; orphan scan runs outside lock
store/sqlite/memories.ts:319 | erase (called by memories remove) | UNSURE | FTS5 'optimize' on memory_words and memory_stems merges whole indexes under lock
store/sqlite/memories.ts:466 | addNow | key | one INSERT plus caller's evidence list
store/sqlite/memories.ts:511 | confirmNow | key | UPDATE by id
store/sqlite/memories.ts:617 | memories.update | key | UPDATE by id
store/sqlite/memories.ts:633 | memories.markStale | key | UPDATE by id plus source reviews of one memory
store/sqlite/memories.ts:650 | memories.remove (via erase, missed by grep) | UNSURE | same erase() wrapper; FTS optimize grows with memory index
store/sqlite/mentions.ts:175 | rebuildMentions | UNSURE | one-off rebuild, REBUILD_BATCH=1000 source texts per write, no byte cap
store/sqlite/mention-sources.ts:159 | confirm | UNSURE | decide() UPDATE mentions WHERE kind=? AND value=?, every mention of the value, unpaged
store/sqlite/mention-sources.ts:163 | reject | UNSURE | same decide() UPDATE over every mention of the value
store/sqlite/money-transactions.ts:315 | transactions.add | key | one wallet, INSERT plus splits (MAX_SPLITS)
store/sqlite/money-transactions.ts:442 | transactions.update | key | UPDATE by id
store/sqlite/money-transactions.ts:480 | transactions.addSplit | key | one transaction, split position by key
store/sqlite/notes.ts:638 | saveFileNote | key | one file; content_hash lookup
store/sqlite/notes.ts:742 | renameFileNote | key | one path to one path
store/sqlite/notes.ts:787 | dateFileNotes | page | caller's list of dates, PK updates per path
store/sqlite/notes.ts:789 | deleteFileNotes | page | caller's list of paths (ingestion passes one path)
store/sqlite/notes.ts:820 | addNote | key | one INSERT
store/sqlite/notes.ts:921 | editNote | key | one UPDATE plus revision INSERT
store/sqlite/notes.ts:939 | removeNote | key | one note, evidence links to it
store/sqlite/notes.ts:948 | addLink | key | one link
store/sqlite/notes.ts:986 | removeLink | key | DELETE by id
store/sqlite/notes.ts:993 | replaceFileLinks | key | links of one document
store/sqlite/notes.ts:1014 | linkMessages | UNSURE | per document, FTS MATCH over messages_fts; hits grow with messages naming the file id
store/sqlite/notes.ts:1049 | replaceFileTags | key | tags of one document
store/sqlite/notes.ts:1080 | resolveLinks | UNSURE | loops every distinct unresolved link target, UPDATE per key; no caller in src, tests only
store/sqlite/note-index.ts:240 | fillTrigrams | UNSURE | batch 200 notes per write, no byte budget (comment: 200 long docs held lock seconds)
store/sqlite/note-index.ts:391 | readyWriter (chunks account_id backfill) | UNSURE | UPDATE chunks WHERE type AND account_id IS NULL, unbounded; orphans stay NULL and repeat
store/sqlite/note-index.ts:401 | readyWriter (state row) | key | one INSERT OR IGNORE
store/sqlite/note-index.ts:414 | readyWriter (event catch-up) | one-off | INSERT SELECT cancelled events once, guarded by marker row
store/sqlite/note-index.ts:430 | readyWriter (analyzer changed) | UNBOUNDED | INSERT OR IGNORE ... SELECT id FROM whole corpus table (emails, attachments) on stemmer change
store/sqlite/note-index.ts:465 | drainCorpus | page | stops at WRITE_TEXT_BYTES text; batch 200 ids
store/sqlite/note-index.ts:511 | resetNoteIndex | one-off | store rebuild; queues every row of every corpus table
store/sqlite/notifications.ts:176 | create | key | one notification plus its few deliveries
store/sqlite/notifications.ts:226 | markRead | one-off | owner command; "all" UPDATEs every unread row, pruned by retention
store/sqlite/notifications.ts:270 | claim | page | ids come from due(limit)
store/sqlite/notifications.ts:279 | settle | key | UPDATE by delivery id
store/sqlite/notifications.ts:298 | retry | key | UPDATE by notification id
store/sqlite/orders.ts:252 | orders.add | key | one order plus its lines; number lookup
store/sqlite/orders.ts:415 | setStatus | key | UPDATE by id
store/sqlite/orders.ts:431 | addLine | key | one order's lines and retotal
store/sqlite/orders.ts:440 | removeLine | key | one order's lines and retotal
store/sqlite/organizations.ts:148 | eraseOrganization | one-off | owner delete; ErasePlan scans pointer tables, forgetDanglingEvidence scans all evidence links
store/sqlite/organizations.ts:155 | mergeOrganizations | one-off | owner merge; move() relinks every row naming the organization
store/sqlite/organizations.ts:166 | unmergeOrganization | one-off | owner undo; moves back the rows recorded by the merge
store/sqlite/organizations.ts:172 | matchOrganizations | UNBOUNDED | reads all live organizations, identities, records, merges, proposals; run after CRM sync
store/sqlite/organizations.ts:174 | decideOrganizationMerge | one-off | owner confirm; mergeOrganizationInto relinks every row naming it
store/sqlite/organizations.ts:368 | updateOrganization | key | UPDATE by id
store/sqlite/organizations.ts:381 | setOwnOrganization | key | one metadata update
store/sqlite/organizations.ts:388 | addOrganizationDomains | key | identities of one organization
store/sqlite/organizations.ts:394 | removeOrganizationDomains | key | identities of one organization
store/sqlite/owner-profile.ts:176 | renameOwner | key | UPDATE persons by id
store/sqlite/owner-profile.ts:183 | addOwnCompany | one-off | owner command; reads every company organization to fold-match the name
store/sqlite/own-identities.ts:69 | linkOwnIdentities | key | persons holding an account's own identity; few per account
store/sqlite/own-identities.ts:124 | linkToOwner | key | merges one person's identities into the owner
store/sqlite/payment-facts.ts:32 | movePaymentFacts | one-off | open-time move, setting-guarded; reads all payment facts, UPDATE facts WHERE type='payment'
store/sqlite/payment-facts.ts:78 | movePaymentFacts (per fact) | one-off | savepoint inside the line 32 write
store/sqlite/people-list.ts:708 | storeKinds (forgetKinds) | page | after a rules change, clears FORGET_PER_WRITE kinds by id per write
store/sqlite/people-list.ts:731 | storeKinds (keepInParts) | page | up to PERSONS_PER_WRITE people and KEPT_ROWS_PER_WRITE rows of bot moves per write, worked out without the lock
store/sqlite/people-list.ts:749 | storeKinds (keepUnderLock) | page | busy store only: works out and keeps SLICE_UNDER_LOCK people per write
store/sqlite/people-list.ts:793 | storeKinds | one-off | settleLegacyBots loops only bots left by pre-v75 builds
store/sqlite/people-list.ts:795 | storeKinds | key | settleNewsletterBots: rule bots found without the lock, checked again by id, one settings upsert
store/sqlite/people-list.ts:799 | storeKinds | key | ruleBotsBack: rule bots found without the lock, each checked again by id
store/sqlite/person-match-scan.ts:787 | scanMatches | UNBOUNDED | settleLinks reads every open identity_link proposal, sidesOf per row
store/sqlite/person-match-scan.ts:796 | scanMatches (sameEmail) | UNSURE | per address group; mergePerson calls settleLinks, which reads all open proposals
store/sqlite/person-match-scan.ts:798 | scanMatches (samePhone) | UNSURE | per phone group; mergePerson calls settleLinks over all open proposals
store/sqlite/person-match-scan.ts:799 | scanMatches (proposeShared) | UNSURE | per group; sharedTraces commonChat joins chat_members of both people
store/sqlite/person-match-scan.ts:802 | scanMatches (guestEmail) | key | one identity, lookup by address, in-memory proposal index
store/sqlite/person-match-scan.ts:804 | scanMatches (forgetNameProposals) | UNBOUNDED | linkRows reads all open proposals, DELETE per matching row
store/sqlite/person-match-scan.ts:809 | scanMatches (sameNameMerge) | UNSURE | namesake group unbounded; each mergePerson runs settleLinks over all proposals
store/sqlite/person-match-scan.ts:811 | scanMatches (sameName) | UNSURE | at most 6 people, but sharedTraces/commonChat scans their chat members
store/sqlite/person-match-scan.ts:814 | scanMatches (sameNameInChats) | key | at most 6 people, in-memory index, no trace scan
store/sqlite/person-match-scan.ts:815 | renameFromOwnAccounts | UNBOUNDED | persons x identity_links x identities x accounts join, no limit
store/sqlite/person-match-scan.ts:816 | scanMatches | key | one store_settings upsert
store/sqlite/person-match-scan.ts:831 | linkPhones | UNBOUNDED | settleLinks(persons) still reads every open proposal via linkRows
store/sqlite/person-match-scan.ts:841 | linkPhones (samePhone) | UNSURE | per phone group; mergePerson calls settleLinks over all open proposals
store/sqlite/person-match-scan.ts:842 | linkPhones (proposeShared) | UNSURE | per group; sharedTraces commonChat joins chat_members
store/sqlite/products.ts:174 | add | key | one INSERT plus supplier and sku lookup
store/sqlite/products.ts:244 | update | key | UPDATE catalog_items by id
store/sqlite/project-transfer/store.ts:25 | restore | one-off | owner project annotation restore, input capped by maxReadBytes (4 MiB default)
store/sqlite/proposed-actions.ts:188 | move | key | one proposed_actions row by id
store/sqlite/proposed-actions.ts:218 | propose | key | one INSERT, account and target lookups by key
store/sqlite/providers.ts:59 | registerProvider | key | one store_settings row holding a small provider list
store/sqlite/recording-outcomes.ts:184 | add | key | one INSERT, max(attempt) over rule/recording/kind/what
store/sqlite/recording-outcomes.ts:229 | forgetRejected | UNSURE | UPDATE all rejected outputs older than cutoff on each rules run, backlog unbounded
store/sqlite/recording-rules.ts:67 | update | key | one rule row by id
store/sqlite/recording-rules.ts:86 | remove | one-off | owner rule removal; DELETE recording_outcomes WHERE rule_id grows with its outcomes
store/sqlite/records.ts:223 | run (dryRun) | one-off | rehearse holds the lock for the whole import stream; flagged dry run
store/sqlite/records.ts:324 | map | one-off | owner command; remap moves all records of the old entity
store/sqlite/records.ts:385 | match | one-off | explicit command; projects all unmatched identity records of an account in one write
store/sqlite/records.ts:399 | match (per record) | one-off | savepoint inside the line 385 write
store/sqlite/record-chunks.ts:216 | saveRecordVectors | page | caller's list from recordsToEmbed(limit); one chunk row per record
store/sqlite/record-run.ts:177 | takeChunk | UNSURE | chunk=1000 records, but completeDependents cascades over all records waiting on a target
store/sqlite/record-run.ts:216 | takeChunk (writeOne) | key | per-record savepoint inside takeChunk
store/sqlite/record-sweep.ts:165 | sweep | page | pages of `chunk` (1000) rows after id cursor, one transaction each
store/sqlite/record-writes.ts:231 | completeDependents | UNSURE | loops all unprojected records pointing at a target, cascading by queue
store/sqlite/relation-proposals.ts:348 | propose | key | one pending-proposal lookup by target_type/target_id index, one INSERT
store/sqlite/relation-proposals.ts:385 | update | key | one link by id or pair
store/sqlite/relation-proposals.ts:390 | proposeUpdate | key | lookup by target index, one INSERT
store/sqlite/relation-proposals.ts:426 | decideUpdate | key | one proposal and one link by id
store/sqlite/relation-proposals.ts:454 | decideProposal | key | one proposal, one link INSERT
store/sqlite/relation-proposals.ts:505 | decideLink | key | one link by id
store/sqlite/relation-roles.ts:113 | addRole | key | one store_settings row
store/sqlite/relation-roles.ts:129 | removeRole | one-off | owner command; usedBy counts links by role and scans proposed_actions payloads
store/sqlite/reported-relations.ts:299 | syncReported | page | caller's relationship list for one CRM page, per-ref withdraw query
store/sqlite/reviewed.ts:159 | decideRow | key | one reviewed row by id
store/sqlite/rollback-copy.ts:131 | rollback copy (raw BEGIN IMMEDIATE) | one-off | CREATE TABLE AS SELECT of every table a migration changes, before migrating
store/sqlite/rollback-copy.ts:380 | rollBack (raw BEGIN IMMEDIATE) | one-off | rewinds and re-copies tables from the rollback copy; owner-run store rollback
store/sqlite/search-index.ts:88 | fillSearchIndex | page | 5000-id window of messages per batch, no byte budget
store/sqlite/search-index.ts:139 | refreshTerms | page | 5000-id window of messages per batch
store/sqlite/search-index.ts:175 | buildTerms | page | 5000 terms per batch
store/sqlite/search-index.ts:193 | resetSearchIndex | one-off | store rebuild; delete-all on FTS, search_terms, search_term_trigrams
store/sqlite/sender-bots.ts:603 | moveToBot | one-off | owner move; groupByDomain scans organization_identities, settleLegacyBots
store/sqlite/sender-bots.ts:643 | moveToPerson | one-off | owner move of a person's or bot's identities; mergePerson settleLinks
store/sqlite/source-review.ts:193 | checkSources | UNSURE | link window bounded by limit, but inExtraction scans all open findings proposals
store/sqlite/source-review.ts:255 | challenge | key | at most 20 evidence refs
store/sqlite/source-review.ts:330 | decide | key | one proposal by id
store/sqlite/stems-fill.ts:51 | fillStems | page | 5000-id window of messages per batch
store/sqlite/stems-fill.ts:63 | fillStems | page | nextQueued(batch) 5000 pending stems
store/sqlite/stems-fill.ts:112 | resetStems | one-off | store rebuild; delete-all on FTS, DELETE FROM message_stems_pending
store/sqlite/subscriptions.ts:459 | add | key | one INSERT, at most 100 prices
store/sqlite/subscriptions.ts:556 | update | key | UPDATE subscriptions by id
store/sqlite/subscriptions.ts:594 | addPrice | key | one price row
store/sqlite/suggested-links.ts:28 | moveSuggestedLinks | one-off | open-time move, setting-guarded; all unconfirmed links, proposals looked up per row
store/sqlite/system-events.ts:255 | emit | key | one INSERT; count(*) bounded by FLOOD_ROWS=1000 per type per day
store/sqlite/system-events.ts:376 | emitToFile | key | same single insert
store/sqlite/tag-consolidation-apply.ts:42 | applyTagConsolidation | page | preview capped by maxRows and maxReadBytes; fixed UPDATE/INSERTs
store/sqlite/tasks.ts:171 | saveCategories | key | store_settings upsert by key
store/sqlite/tasks.ts:233 | insert (task) | key | counter update, one task insert, one event
store/sqlite/tasks.ts:291 | update (task) | key | UPDATE tasks by id plus events
store/sqlite/tasks.ts:333 | answer | key | UPDATE by id, delete and insert one link
store/sqlite/tasks.ts:355 | judge | key | UPDATE by id plus one event
store/sqlite/task-close-store.ts:52 | saveAgentClose | key | store_settings upsert by key
store/sqlite/task-close-store.ts:54 | saveFirstPassPerChat | key | store_settings upsert/delete by key
store/sqlite/task-close-store.ts:57 | suggestClose | key | UPDATE tasks by id plus one task_events insert
store/sqlite/task-close-store.ts:90 | recordCloseCertainty | key | UPDATE tasks by id plus one task_events insert
store/sqlite/task-comments.ts:53 | addComment | key | one notes INSERT
store/sqlite/task-pairs.ts:178 | settle | key | pair lookup by task ids, one insert or update by id
store/sqlite/task-pairs.ts:238 | followUp | page | loops at most 40 similar candidates (limit 40, line ~268), returns at first match
store/sqlite/task-pairs.ts:281 | reviewDuplicates | page | inserts for at most 40 similar tasks (limit: 40)
store/sqlite/task-pairs.ts:314 | recordPair | key | lookup by ids, one insert or update by id
store/sqlite/task-pairs.ts:362 | merge | key | one task's own links and rows by id; cycle check capped
store/sqlite/task-pairs.ts:419 | unmerge | key | delete link by id, update task by id, one pair
store/sqlite/task-relations.ts:136 | linkTask | page | cycle walk capped at 10001 nodes, then one insert
store/sqlite/task-relations.ts:153 | unlinkTask | key | DELETE links by from/to/kind
store/sqlite/task-titles.ts:74 | fillFoundTaskTitles | UNSURE | 500 rows per batch, but the scan to find them may cross all tasks
store/sqlite/templates.ts:80 | save | key | history insert and upsert by (key, channel, language)
store/sqlite/templates.ts:94 | reset | key | history insert and DELETE by template address
store/sqlite/test-accounts.ts:19 | purgeTestAccounts | one-off | on open once, guarded by a migration-48 setting; purges "chat" provider accounts
store/sqlite/tracker-chunks.ts:175 | refreshTrackerChunks | key | one store_settings upsert
store/sqlite/tracker-chunks.ts:183 | refreshTrackerChunks recut | page | backfillByBytes, 200 ids and 1 MiB text per write
store/sqlite/tracker-chunks.ts:209 | refreshTrackerChunks | key | delete and upsert two store_settings rows
store/sqlite/tracker-chunks.ts:218 | refreshTrackerChunks backfill | page | backfillByBytes, 200 ids and 1 MiB text per write
store/sqlite/tracker-chunks.ts:282 | trackerChunksToEmbed | page | re-cuts only stale owners found within caller's limit
store/sqlite/tracker.ts:261 | resetTrackerItemWords | one-off | full scan and rewrite of tracker_items plus FTS rebuild; store rebuild
store/sqlite/tracker.ts:331 | save | UNSURE | page of records, but relinkTrackerKeys re-parses every text mentioning each key
store/sqlite/tracker.ts:533 | removeUnlisted batch | page | 500 ids per write (UNLISTED_BATCH); relink caveat as save
store/sqlite/tracker.ts:551 | removeUnlisted restoreListed | page | fixed here: deleted listed items read before the write, restored ones re-checked under it
store/sqlite/tracker.ts:583 | scopeOut inBatches | page | 1000 ids per write (SCOPE_BATCH); relink caveat as save
store/sqlite/tracker.ts:613 | saveStates | key | upserts of the given sync state keys
store/sqlite/vectors.ts:555 | saveReadiness (raw BEGIN IMMEDIATE) | UNSURE | one PK upsert per built chat of the account, all in one write
store/sqlite/vector-index.ts:110 | fillVectorIndexes (ensureVectorIndex) | key | one vector_indexes insert and CREATE VIRTUAL TABLE per model
store/sqlite/vector-index.ts:126 | fillVectorIndexes batch | page | 1000 hashes per write; chunks per hash not capped
store/sqlite/vocabulary.ts:362 | addVocabularyAlias | page | reads whole catalog inside write, capped 5000 entries and 4 MiB
store/sqlite/vocabulary.ts:390 | removeVocabularyAlias | page | catalog read capped 5000 entries and 4 MiB, one DELETE by id
store/sqlite/wallets.ts:215 | add (wallet) | key | one financial_accounts INSERT
store/sqlite/wallets.ts:276 | update (wallet) | key | UPDATE by id
store/sqlite/words.ts:148 | fillSourceTerms | page | 5000 terms per write (batch = 5000), trigram inserts
store/sqlite/work-tasks.ts:676 | create | key | counter update, task insert, events
store/sqlite/work-tasks.ts:717 | edit | key | UPDATE by id; subtasks only when moving project, per-task subtree
store/sqlite/work-tasks.ts:726 | editNow | key | edit of one task by id
store/sqlite/work-tasks.ts:731 | move | UNSURE | columnOf reads whole board column, then edits each task in the priority band
store/sqlite/work-tasks.ts:742 | assign | key | one assignment lookup and insert
store/sqlite/work-tasks.ts:787 | unassign | key | DELETE one assignment by task, person, role
store/sqlite/work-tasks.ts:848 | claim | key | UPDATE tasks by id
store/sqlite/work-tasks.ts:877 | release | key | UPDATE tasks by id
store/sync.ts:68 | setSyncState | key | one sync_cursors upsert
store/sync.ts:76 | applyDelta | UNSURE | state holds one key per stored id page (sync/rounds.ts:262); chats and members unpaged
store/sync.ts:88 | claim | key | one fetch_leases upsert
store/sync.ts:101 | markRange | key | merges the few ranges touching one chat range
store/tags.ts:21 | addTags | key | taggings upserts for one target and a short tag list
store/tags.ts:29 | removeTags | key | taggings deletes for one target and a short tag list
store/testing/older-store.ts:379 | withoutVersion73 (raw BEGIN) | one-off | test fixture on a temp store: copies fixed tables
store/vectors.ts:151 | saveImageChunks | UNBOUNDED | gone-delete and loop cover every image of the chat, not a page
store/vectors.ts:203 | savePictures | page | pictures from picturesToEmbed(limit)
store/vectors.ts:246 | saveMessageVectors | page | one embed batch (perBatch) of messages
store/vectors.ts:301 | clearVectors | one-off | `embeddings clear` for one chat: deletes vectors of all its chunks
store/vectors.ts:436 | saveVectors | page | one embed batch of vectors
testing/code-store.ts:54 | seedCodeStore (raw BEGIN) | one-off | test seed, fixed small shape on a temp store
