-- A trigger's OR IGNORE gives way to the conflict policy of the statement that fired it, and an upsert that
-- updates runs as OR ABORT: a row already queued failed the whole write. An ON CONFLICT clause holds.
DROP TRIGGER involvement_chat_member_ai;
--> statement-breakpoint
CREATE TRIGGER involvement_chat_member_ai AFTER INSERT ON chat_members BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('chat', new.chat_id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_chat_member_ad;
--> statement-breakpoint
CREATE TRIGGER involvement_chat_member_ad AFTER DELETE ON chat_members BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('chat', old.chat_id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER message_stems_ai;
--> statement-breakpoint
CREATE TRIGGER message_stems_ai AFTER INSERT ON messages WHEN new.text <> '' BEGIN
  INSERT OR IGNORE INTO message_stems_pending (id) VALUES (new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER message_stems_au;
--> statement-breakpoint
CREATE TRIGGER message_stems_au AFTER UPDATE OF text, sender_identity_id, chat_id ON messages
  WHEN old.text IS NOT new.text
    OR old.sender_identity_id IS NOT new.sender_identity_id
    OR old.chat_id IS NOT new.chat_id BEGIN
  INSERT OR IGNORE INTO message_stems_pending (id) VALUES (new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER document_index_ai;
--> statement-breakpoint
CREATE TRIGGER document_index_ai AFTER INSERT ON documents BEGIN
  INSERT OR IGNORE INTO document_index_pending (indexable_type, id) VALUES ('document', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER document_index_au;
--> statement-breakpoint
CREATE TRIGGER document_index_au AFTER UPDATE OF title, body, deleted_at, account_id ON documents
  WHEN old.title IS NOT new.title OR old.body IS NOT new.body OR old.deleted_at IS NOT new.deleted_at
    OR old.account_id IS NOT new.account_id BEGIN
  INSERT OR IGNORE INTO document_index_pending (indexable_type, id) VALUES ('document', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER note_index_ai;
--> statement-breakpoint
CREATE TRIGGER note_index_ai AFTER INSERT ON notes BEGIN
  INSERT OR IGNORE INTO note_index_pending (indexable_type, id) VALUES ('note', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER note_index_au;
--> statement-breakpoint
CREATE TRIGGER note_index_au AFTER UPDATE OF title, body, deleted_at, notable_type, notable_id ON notes
  WHEN old.title IS NOT new.title OR old.body IS NOT new.body OR old.deleted_at IS NOT new.deleted_at
    OR old.notable_type IS NOT new.notable_type OR old.notable_id IS NOT new.notable_id BEGIN
  INSERT OR IGNORE INTO note_index_pending (indexable_type, id) VALUES ('note', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER memory_index_ai;
--> statement-breakpoint
CREATE TRIGGER memory_index_ai AFTER INSERT ON memories BEGIN
  INSERT OR IGNORE INTO memory_index_pending (indexable_type, id) VALUES ('memory', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER memory_index_au;
--> statement-breakpoint
CREATE TRIGGER memory_index_au AFTER UPDATE OF body, status, scope, subject_type, subject_id ON memories
  WHEN old.body IS NOT new.body OR old.status IS NOT new.status OR old.scope IS NOT new.scope
    OR old.subject_type IS NOT new.subject_type OR old.subject_id IS NOT new.subject_id BEGIN
  INSERT OR IGNORE INTO memory_index_pending (indexable_type, id) VALUES ('memory', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER email_index_ai;
--> statement-breakpoint
CREATE TRIGGER email_index_ai AFTER INSERT ON emails BEGIN
  INSERT OR IGNORE INTO email_index_pending (indexable_type, id) VALUES ('email', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER email_index_au;
--> statement-breakpoint
CREATE TRIGGER email_index_au AFTER UPDATE OF subject, body_text, deleted_at, email_thread_id ON emails
  WHEN old.subject IS NOT new.subject OR old.body_text IS NOT new.body_text
    OR old.deleted_at IS NOT new.deleted_at OR old.email_thread_id IS NOT new.email_thread_id BEGIN
  INSERT OR IGNORE INTO email_index_pending (indexable_type, id) VALUES ('email', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER meeting_transcript_row_index_ai;
--> statement-breakpoint
CREATE TRIGGER meeting_transcript_row_index_ai AFTER INSERT ON meeting_transcript_rows BEGIN
  INSERT OR IGNORE INTO meeting_index_pending (indexable_type, id) VALUES ('meeting_transcript_row', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER meeting_transcript_row_index_au;
--> statement-breakpoint
CREATE TRIGGER meeting_transcript_row_index_au AFTER UPDATE OF text ON meeting_transcript_rows
  WHEN old.text IS NOT new.text BEGIN
  INSERT OR IGNORE INTO meeting_index_pending (indexable_type, id) VALUES ('meeting_transcript_row', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER meeting_transcript_row_index_ad;
--> statement-breakpoint
CREATE TRIGGER meeting_transcript_row_index_ad AFTER DELETE ON meeting_transcript_rows BEGIN
  INSERT OR IGNORE INTO meeting_index_pending (indexable_type, id) VALUES ('meeting_transcript_row', old.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER meeting_chat_message_index_ai;
--> statement-breakpoint
CREATE TRIGGER meeting_chat_message_index_ai AFTER INSERT ON meeting_chat_messages BEGIN
  INSERT OR IGNORE INTO meeting_index_pending (indexable_type, id) VALUES ('meeting_chat_message', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER meeting_chat_message_index_au;
--> statement-breakpoint
CREATE TRIGGER meeting_chat_message_index_au AFTER UPDATE OF text ON meeting_chat_messages
  WHEN old.text IS NOT new.text BEGIN
  INSERT OR IGNORE INTO meeting_index_pending (indexable_type, id) VALUES ('meeting_chat_message', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER meeting_chat_message_index_ad;
--> statement-breakpoint
CREATE TRIGGER meeting_chat_message_index_ad AFTER DELETE ON meeting_chat_messages BEGIN
  INSERT OR IGNORE INTO meeting_index_pending (indexable_type, id) VALUES ('meeting_chat_message', old.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER meeting_summary_index_ai;
--> statement-breakpoint
CREATE TRIGGER meeting_summary_index_ai AFTER INSERT ON meeting_summaries BEGIN
  INSERT OR IGNORE INTO meeting_index_pending (indexable_type, id) VALUES ('meeting_summary', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER meeting_summary_index_au;
--> statement-breakpoint
CREATE TRIGGER meeting_summary_index_au AFTER UPDATE OF title, overview, sections, next_steps, content ON meeting_summaries
  WHEN old.title IS NOT new.title OR old.overview IS NOT new.overview OR old.sections IS NOT new.sections
    OR old.next_steps IS NOT new.next_steps OR old.content IS NOT new.content BEGIN
  INSERT OR IGNORE INTO meeting_index_pending (indexable_type, id) VALUES ('meeting_summary', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER meeting_summary_index_ad;
--> statement-breakpoint
CREATE TRIGGER meeting_summary_index_ad AFTER DELETE ON meeting_summaries BEGIN
  INSERT OR IGNORE INTO meeting_index_pending (indexable_type, id) VALUES ('meeting_summary', old.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_message_ai;
--> statement-breakpoint
CREATE TRIGGER involvement_message_ai AFTER INSERT ON messages BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('message', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_message_au;
--> statement-breakpoint
CREATE TRIGGER involvement_message_au AFTER UPDATE OF sender_identity_id, mentions, deleted_at, sent_at, chat_id ON messages
  WHEN old.sender_identity_id IS NOT new.sender_identity_id OR old.mentions IS NOT new.mentions
    OR old.deleted_at IS NOT new.deleted_at OR old.sent_at IS NOT new.sent_at OR old.chat_id IS NOT new.chat_id BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('message', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_message_ad;
--> statement-breakpoint
CREATE TRIGGER involvement_message_ad AFTER DELETE ON messages BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('message', old.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_chat_scope;
--> statement-breakpoint
CREATE TRIGGER involvement_chat_scope AFTER UPDATE OF scope ON chats WHEN old.scope IS NOT new.scope BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('chat', new.id) ON CONFLICT DO NOTHING;
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'message', id FROM messages WHERE chat_id = new.id ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_meeting_au;
--> statement-breakpoint
CREATE TRIGGER involvement_meeting_au AFTER UPDATE OF deleted_at, started_at ON meetings
  WHEN old.deleted_at IS NOT new.deleted_at OR old.started_at IS NOT new.started_at BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('meeting', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_meeting_ad;
--> statement-breakpoint
CREATE TRIGGER involvement_meeting_ad AFTER DELETE ON meetings BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('meeting', old.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_meeting_participant_ai;
--> statement-breakpoint
CREATE TRIGGER involvement_meeting_participant_ai AFTER INSERT ON meeting_participants BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('meeting', new.meeting_id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_meeting_participant_au;
--> statement-breakpoint
CREATE TRIGGER involvement_meeting_participant_au AFTER UPDATE OF identity_id ON meeting_participants WHEN old.identity_id IS NOT new.identity_id BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('meeting', new.meeting_id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_meeting_participant_ad;
--> statement-breakpoint
CREATE TRIGGER involvement_meeting_participant_ad AFTER DELETE ON meeting_participants BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('meeting', old.meeting_id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_email_ai;
--> statement-breakpoint
CREATE TRIGGER involvement_email_ai AFTER INSERT ON emails BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('email', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_email_au;
--> statement-breakpoint
CREATE TRIGGER involvement_email_au AFTER UPDATE OF from_identity_id, deleted_at, sent_at, received_at ON emails
  WHEN old.from_identity_id IS NOT new.from_identity_id OR old.deleted_at IS NOT new.deleted_at
    OR old.sent_at IS NOT new.sent_at OR old.received_at IS NOT new.received_at BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('email', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_email_ad;
--> statement-breakpoint
CREATE TRIGGER involvement_email_ad AFTER DELETE ON emails BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('email', old.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_email_recipient_ai;
--> statement-breakpoint
CREATE TRIGGER involvement_email_recipient_ai AFTER INSERT ON email_recipients BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('email', new.email_id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_email_recipient_ad;
--> statement-breakpoint
CREATE TRIGGER involvement_email_recipient_ad AFTER DELETE ON email_recipients BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('email', old.email_id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_task_ai;
--> statement-breakpoint
CREATE TRIGGER involvement_task_ai AFTER INSERT ON tasks BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('task', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_task_au;
--> statement-breakpoint
CREATE TRIGGER involvement_task_au AFTER UPDATE OF author_type, author_id, deleted_at, project_id ON tasks
  WHEN old.author_type IS NOT new.author_type OR old.author_id IS NOT new.author_id
    OR old.deleted_at IS NOT new.deleted_at OR old.project_id IS NOT new.project_id BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('task', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_task_ad;
--> statement-breakpoint
CREATE TRIGGER involvement_task_ad AFTER DELETE ON tasks BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('task', old.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_task_assignment_ai;
--> statement-breakpoint
CREATE TRIGGER involvement_task_assignment_ai AFTER INSERT ON task_assignments BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('task', new.task_id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_task_assignment_ad;
--> statement-breakpoint
CREATE TRIGGER involvement_task_assignment_ad AFTER DELETE ON task_assignments BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('task', old.task_id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_project_scope;
--> statement-breakpoint
CREATE TRIGGER involvement_project_scope AFTER UPDATE OF scope ON projects WHEN old.scope IS NOT new.scope BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('project', new.id) ON CONFLICT DO NOTHING;
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'task', id FROM tasks WHERE project_id = new.id ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_document_au;
--> statement-breakpoint
CREATE TRIGGER involvement_document_au AFTER UPDATE OF deleted_at ON documents WHEN old.deleted_at IS NOT new.deleted_at BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('document', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_document_ad;
--> statement-breakpoint
CREATE TRIGGER involvement_document_ad AFTER DELETE ON documents BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('document', old.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_link_ai;
--> statement-breakpoint
CREATE TRIGGER involvement_link_ai AFTER INSERT ON links BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES (new.from_type, new.from_id) ON CONFLICT DO NOTHING;
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT new.to_type, new.to_id
    WHERE new.from_type IN ('person', 'identity') AND new.to_id IS NOT NULL ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_link_au;
--> statement-breakpoint
CREATE TRIGGER involvement_link_au AFTER UPDATE ON links BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES (old.from_type, old.from_id) ON CONFLICT DO NOTHING;
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT old.to_type, old.to_id
    WHERE old.from_type IN ('person', 'identity') AND old.to_id IS NOT NULL ON CONFLICT DO NOTHING;
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES (new.from_type, new.from_id) ON CONFLICT DO NOTHING;
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT new.to_type, new.to_id
    WHERE new.from_type IN ('person', 'identity') AND new.to_id IS NOT NULL ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_link_ad;
--> statement-breakpoint
CREATE TRIGGER involvement_link_ad AFTER DELETE ON links BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES (old.from_type, old.from_id) ON CONFLICT DO NOTHING;
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT old.to_type, old.to_id
    WHERE old.from_type IN ('person', 'identity') AND old.to_id IS NOT NULL ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER mention_pending_message_ai;
--> statement-breakpoint
CREATE TRIGGER mention_pending_message_ai AFTER INSERT ON messages WHEN new.text <> '' BEGIN
  INSERT OR IGNORE INTO mention_pending (source_type, source_id) VALUES ('message', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER mention_pending_message_au;
--> statement-breakpoint
CREATE TRIGGER mention_pending_message_au AFTER UPDATE OF text ON messages WHEN old.text IS NOT new.text BEGIN
  INSERT OR IGNORE INTO mention_pending (source_type, source_id) VALUES ('message', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER mention_pending_attachment_ai;
--> statement-breakpoint
CREATE TRIGGER mention_pending_attachment_ai AFTER INSERT ON attachments
  WHEN new.attachable_type = 'message' AND coalesce(new.text, '') <> '' BEGIN
  INSERT OR IGNORE INTO mention_pending (source_type, source_id) VALUES ('attachment', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER mention_pending_attachment_au;
--> statement-breakpoint
CREATE TRIGGER mention_pending_attachment_au AFTER UPDATE OF text, extractor ON attachments
  WHEN new.attachable_type = 'message' AND (old.text IS NOT new.text OR old.extractor IS NOT new.extractor) BEGIN
  INSERT OR IGNORE INTO mention_pending (source_type, source_id) VALUES ('attachment', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER task_index_ai;
--> statement-breakpoint
CREATE TRIGGER task_index_ai AFTER INSERT ON tasks BEGIN
  INSERT OR IGNORE INTO task_index_pending (indexable_type, id) VALUES ('task', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER task_index_au;
--> statement-breakpoint
CREATE TRIGGER task_index_au AFTER UPDATE OF title, description, deleted_at ON tasks
  WHEN old.title IS NOT new.title OR old.description IS NOT new.description OR old.deleted_at IS NOT new.deleted_at BEGIN
  INSERT OR IGNORE INTO task_index_pending (indexable_type, id) VALUES ('task', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER mention_pending_document_ai;
--> statement-breakpoint
CREATE TRIGGER mention_pending_document_ai AFTER INSERT ON documents WHEN coalesce(new.body, '') <> '' BEGIN
  INSERT OR IGNORE INTO mention_pending (source_type, source_id) VALUES ('document', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER mention_pending_document_au;
--> statement-breakpoint
CREATE TRIGGER mention_pending_document_au AFTER UPDATE OF body, deleted_at ON documents
  WHEN old.body IS NOT new.body OR old.deleted_at IS NOT new.deleted_at BEGIN
  INSERT OR IGNORE INTO mention_pending (source_type, source_id) VALUES ('document', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER mention_pending_note_ai;
--> statement-breakpoint
CREATE TRIGGER mention_pending_note_ai AFTER INSERT ON notes WHEN coalesce(new.body, '') <> '' BEGIN
  INSERT OR IGNORE INTO mention_pending (source_type, source_id) VALUES ('note', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER mention_pending_note_au;
--> statement-breakpoint
CREATE TRIGGER mention_pending_note_au AFTER UPDATE OF body, deleted_at ON notes
  WHEN old.body IS NOT new.body OR old.deleted_at IS NOT new.deleted_at BEGIN
  INSERT OR IGNORE INTO mention_pending (source_type, source_id) VALUES ('note', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER mention_pending_email_ai;
--> statement-breakpoint
CREATE TRIGGER mention_pending_email_ai AFTER INSERT ON emails WHEN coalesce(new.body_text, '') <> '' BEGIN
  INSERT OR IGNORE INTO mention_pending (source_type, source_id) VALUES ('email', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER mention_pending_email_au;
--> statement-breakpoint
CREATE TRIGGER mention_pending_email_au AFTER UPDATE OF body_text, deleted_at ON emails
  WHEN old.body_text IS NOT new.body_text OR old.deleted_at IS NOT new.deleted_at BEGIN
  INSERT OR IGNORE INTO mention_pending (source_type, source_id) VALUES ('email', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER transcript_index_ai;
--> statement-breakpoint
CREATE TRIGGER transcript_index_ai AFTER INSERT ON attachments
  WHEN new.attachable_type = 'message' AND (coalesce(new.extractor, '') LIKE 'speech:%'
    OR new.kind IN ('voice', 'video_note') OR coalesce(new.mime, '') = 'audio/ogg') BEGIN
  INSERT OR IGNORE INTO transcript_index_pending (indexable_type, id) VALUES ('attachment', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER transcript_index_au;
--> statement-breakpoint
CREATE TRIGGER transcript_index_au AFTER UPDATE OF text, kind, mime, extractor, attachable_type ON attachments
  WHEN (old.text IS NOT new.text OR old.kind IS NOT new.kind OR old.mime IS NOT new.mime
    OR old.extractor IS NOT new.extractor OR old.attachable_type IS NOT new.attachable_type)
    AND ((new.attachable_type = 'message' AND (coalesce(new.extractor, '') LIKE 'speech:%'
      OR new.kind IN ('voice', 'video_note') OR coalesce(new.mime, '') = 'audio/ogg'))
    OR (old.attachable_type = 'message' AND (coalesce(old.extractor, '') LIKE 'speech:%'
      OR old.kind IN ('voice', 'video_note') OR coalesce(old.mime, '') = 'audio/ogg'))) BEGIN
  INSERT OR IGNORE INTO transcript_index_pending (indexable_type, id) VALUES ('attachment', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER event_index_ai;
--> statement-breakpoint
CREATE TRIGGER event_index_ai AFTER INSERT ON events BEGIN
  INSERT OR IGNORE INTO event_index_pending (indexable_type, id) VALUES ('event', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER event_index_au;
--> statement-breakpoint
CREATE TRIGGER event_index_au AFTER UPDATE OF title, description, location, deleted_at ON events
  WHEN old.title IS NOT new.title OR old.description IS NOT new.description OR old.location IS NOT new.location
    OR old.deleted_at IS NOT new.deleted_at BEGIN
  INSERT OR IGNORE INTO event_index_pending (indexable_type, id) VALUES ('event', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER event_index_entry_au;
--> statement-breakpoint
CREATE TRIGGER event_index_entry_au AFTER UPDATE OF event_id, event_type, deleted_at ON calendar_entries
  WHEN old.event_id IS NOT new.event_id OR old.event_type IS NOT new.event_type OR old.deleted_at IS NOT new.deleted_at BEGIN
  INSERT OR IGNORE INTO event_index_pending (indexable_type, id)
    SELECT 'event', value FROM (SELECT old.event_id AS value UNION SELECT new.event_id) WHERE value IS NOT NULL ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER event_index_participant_ai;
--> statement-breakpoint
CREATE TRIGGER event_index_participant_ai AFTER INSERT ON calendar_entry_participants BEGIN
  INSERT OR IGNORE INTO event_index_pending (indexable_type, id)
    SELECT 'event', event_id FROM calendar_entries WHERE id = new.entry_id AND event_id IS NOT NULL ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER event_index_participant_au;
--> statement-breakpoint
CREATE TRIGGER event_index_participant_au AFTER UPDATE OF name ON calendar_entry_participants
  WHEN old.name IS NOT new.name BEGIN
  INSERT OR IGNORE INTO event_index_pending (indexable_type, id)
    SELECT 'event', event_id FROM calendar_entries WHERE id = new.entry_id AND event_id IS NOT NULL ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER event_index_participant_ad;
--> statement-breakpoint
CREATE TRIGGER event_index_participant_ad AFTER DELETE ON calendar_entry_participants BEGIN
  INSERT OR IGNORE INTO event_index_pending (indexable_type, id)
    SELECT 'event', event_id FROM calendar_entries WHERE id = old.entry_id AND event_id IS NOT NULL ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER mention_pending_attachment_contact_ai;
--> statement-breakpoint
CREATE TRIGGER mention_pending_attachment_contact_ai AFTER INSERT ON attachments
  WHEN new.attachable_type = 'message' AND new.contact IS NOT NULL BEGIN
  INSERT OR IGNORE INTO mention_pending (source_type, source_id) VALUES ('attachment', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER mention_pending_attachment_contact_au;
--> statement-breakpoint
CREATE TRIGGER mention_pending_attachment_contact_au AFTER UPDATE OF contact ON attachments
  WHEN new.attachable_type = 'message' AND old.contact IS NOT new.contact BEGIN
  INSERT OR IGNORE INTO mention_pending (source_type, source_id) VALUES ('attachment', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_tracker_item_ai;
--> statement-breakpoint
CREATE TRIGGER involvement_tracker_item_ai AFTER INSERT ON tracker_items WHEN new.kind IN ('issue', 'comment') BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'tracker_item', new.id WHERE new.kind = 'issue' ON CONFLICT DO NOTHING;
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'tracker_item', id FROM tracker_items
    WHERE new.kind = 'comment' AND account_id = new.account_id AND kind = 'issue' AND external_id = new.parent_id ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_tracker_item_au;
--> statement-breakpoint
CREATE TRIGGER involvement_tracker_item_au AFTER UPDATE OF data, deleted_at, out_of_scope_at, source_created_at,
  source_updated_at, parent_id ON tracker_items
  WHEN new.kind IN ('issue', 'comment') AND (old.data IS NOT new.data OR old.deleted_at IS NOT new.deleted_at
    OR old.out_of_scope_at IS NOT new.out_of_scope_at OR old.source_created_at IS NOT new.source_created_at
    OR old.source_updated_at IS NOT new.source_updated_at OR old.parent_id IS NOT new.parent_id) BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'tracker_item', new.id WHERE new.kind = 'issue' ON CONFLICT DO NOTHING;
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'tracker_item', id FROM tracker_items
    WHERE new.kind = 'comment' AND account_id = new.account_id AND kind = 'issue'
      AND external_id IN (old.parent_id, new.parent_id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_tracker_item_ad;
--> statement-breakpoint
CREATE TRIGGER involvement_tracker_item_ad AFTER DELETE ON tracker_items WHEN old.kind IN ('issue', 'comment') BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'tracker_item', old.id WHERE old.kind = 'issue' ON CONFLICT DO NOTHING;
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'tracker_item', id FROM tracker_items
    WHERE old.kind = 'comment' AND account_id = old.account_id AND kind = 'issue' AND external_id = old.parent_id ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_code_change_ai;
--> statement-breakpoint
CREATE TRIGGER involvement_code_change_ai AFTER INSERT ON code_changes BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('code_change', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_code_change_au;
--> statement-breakpoint
CREATE TRIGGER involvement_code_change_au AFTER UPDATE OF author_identity_id, merged_by_identity_id, deleted_at,
  external_created_at, merged_at ON code_changes
  WHEN old.author_identity_id IS NOT new.author_identity_id OR old.merged_by_identity_id IS NOT new.merged_by_identity_id
    OR old.deleted_at IS NOT new.deleted_at OR old.external_created_at IS NOT new.external_created_at
    OR old.merged_at IS NOT new.merged_at BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('code_change', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_code_change_ad;
--> statement-breakpoint
CREATE TRIGGER involvement_code_change_ad AFTER DELETE ON code_changes BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('code_change', old.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_code_review_ai;
--> statement-breakpoint
CREATE TRIGGER involvement_code_review_ai AFTER INSERT ON code_reviews BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('code_change', new.change_id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_code_review_au;
--> statement-breakpoint
CREATE TRIGGER involvement_code_review_au AFTER UPDATE OF author_identity_id, deleted_at, change_id, submitted_at
  ON code_reviews
  WHEN old.author_identity_id IS NOT new.author_identity_id OR old.deleted_at IS NOT new.deleted_at
    OR old.change_id IS NOT new.change_id OR old.submitted_at IS NOT new.submitted_at BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('code_change', old.change_id) ON CONFLICT DO NOTHING;
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('code_change', new.change_id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_code_review_ad;
--> statement-breakpoint
CREATE TRIGGER involvement_code_review_ad AFTER DELETE ON code_reviews BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('code_change', old.change_id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_code_comment_ai;
--> statement-breakpoint
CREATE TRIGGER involvement_code_comment_ai AFTER INSERT ON code_comments
  WHEN new.commentable_type = 'code_change' AND new.commentable_id IS NOT NULL BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('code_change', new.commentable_id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_code_comment_au;
--> statement-breakpoint
CREATE TRIGGER involvement_code_comment_au AFTER UPDATE OF author_identity_id, deleted_at, commentable_type,
  commentable_id, external_created_at ON code_comments
  WHEN old.author_identity_id IS NOT new.author_identity_id OR old.deleted_at IS NOT new.deleted_at
    OR old.commentable_type IS NOT new.commentable_type OR old.commentable_id IS NOT new.commentable_id
    OR old.external_created_at IS NOT new.external_created_at BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'code_change', old.commentable_id
    WHERE old.commentable_type = 'code_change' AND old.commentable_id IS NOT NULL ON CONFLICT DO NOTHING;
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'code_change', new.commentable_id
    WHERE new.commentable_type = 'code_change' AND new.commentable_id IS NOT NULL ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_code_comment_ad;
--> statement-breakpoint
CREATE TRIGGER involvement_code_comment_ad AFTER DELETE ON code_comments
  WHEN old.commentable_type = 'code_change' AND old.commentable_id IS NOT NULL BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('code_change', old.commentable_id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_content_post_ai;
--> statement-breakpoint
CREATE TRIGGER involvement_content_post_ai AFTER INSERT ON content_posts BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('post', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_content_post_au;
--> statement-breakpoint
CREATE TRIGGER involvement_content_post_au AFTER UPDATE OF data, deleted_at, published_at, source_created_at,
  source_updated_at ON content_posts
  WHEN old.data IS NOT new.data OR old.deleted_at IS NOT new.deleted_at OR old.published_at IS NOT new.published_at
    OR old.source_created_at IS NOT new.source_created_at OR old.source_updated_at IS NOT new.source_updated_at BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('post', new.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_content_post_ad;
--> statement-breakpoint
CREATE TRIGGER involvement_content_post_ad AFTER DELETE ON content_posts BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('post', old.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_account_scope;
--> statement-breakpoint
CREATE TRIGGER involvement_account_scope AFTER UPDATE OF scope ON accounts WHEN old.scope IS NOT new.scope BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'chat', id FROM chats WHERE account_id = new.id ON CONFLICT DO NOTHING;
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'message', id FROM messages WHERE account_id = new.id ON CONFLICT DO NOTHING;
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'meeting', id FROM meetings WHERE account_id = new.id ON CONFLICT DO NOTHING;
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'email', id FROM emails WHERE account_id = new.id ON CONFLICT DO NOTHING;
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'tracker_item', id FROM tracker_items
    WHERE account_id = new.id AND kind = 'issue' ON CONFLICT DO NOTHING;
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'code_change', id FROM code_changes
    WHERE account_id = new.id ON CONFLICT DO NOTHING;
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'post', id FROM content_posts
    WHERE account_id = new.id ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
DROP TRIGGER involvement_identity_link_ai;
--> statement-breakpoint
CREATE TRIGGER involvement_identity_link_ai AFTER INSERT ON identity_links BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'message', id FROM messages WHERE sender_identity_id = new.identity_id ON CONFLICT DO NOTHING;
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'chat', chat_id FROM chat_members WHERE identity_id = new.identity_id ON CONFLICT DO NOTHING;
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'meeting', meeting_id FROM meeting_participants WHERE identity_id = new.identity_id ON CONFLICT DO NOTHING;
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'email', id FROM emails WHERE from_identity_id = new.identity_id ON CONFLICT DO NOTHING;
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'email', email_id FROM email_recipients WHERE identity_id = new.identity_id ON CONFLICT DO NOTHING;
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT from_type, from_id FROM links WHERE to_type = 'identity' AND to_id = new.identity_id ON CONFLICT DO NOTHING;
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id)
    SELECT 'code_change', cc.id FROM identities i JOIN accounts a ON a.provider = i.provider
      JOIN code_identities ci ON ci.account_id = a.id AND ci.external_id = i.external_id
      JOIN code_changes cc ON cc.author_identity_id = ci.id WHERE i.id = new.identity_id
    UNION SELECT 'code_change', cc.id FROM identities i JOIN accounts a ON a.provider = i.provider
      JOIN code_identities ci ON ci.account_id = a.id AND ci.external_id = i.external_id
      JOIN code_changes cc ON cc.merged_by_identity_id = ci.id WHERE i.id = new.identity_id
    UNION SELECT 'code_change', r.change_id FROM identities i JOIN accounts a ON a.provider = i.provider
      JOIN code_identities ci ON ci.account_id = a.id AND ci.external_id = i.external_id
      JOIN code_reviews r ON r.author_identity_id = ci.id WHERE i.id = new.identity_id
    UNION SELECT 'code_change', cm.commentable_id FROM identities i JOIN accounts a ON a.provider = i.provider
      JOIN code_identities ci ON ci.account_id = a.id AND ci.external_id = i.external_id
      JOIN code_comments cm ON cm.author_identity_id = ci.id
      WHERE i.id = new.identity_id AND cm.commentable_type = 'code_change' AND cm.commentable_id IS NOT NULL ON CONFLICT DO NOTHING;
  -- The unary `+` drops the column's affinity: only then does SQLite search the JSON indexes with it.
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id)
    SELECT 'tracker_item', t.id FROM identities i JOIN accounts a ON a.provider = i.provider
      JOIN tracker_items t ON t.account_id = a.id AND t.kind = 'issue' AND json_extract(t.data, '$.creator') = +i.external_id
      WHERE i.id = new.identity_id
    UNION SELECT 'tracker_item', t.id FROM identities i JOIN accounts a ON a.provider = i.provider
      JOIN tracker_items t ON t.account_id = a.id AND t.kind = 'issue' AND json_extract(t.data, '$.assignee') = +i.external_id
      WHERE i.id = new.identity_id
    UNION SELECT 'tracker_item', p.id FROM identities i JOIN accounts a ON a.provider = i.provider
      JOIN tracker_items c ON c.account_id = a.id AND c.kind = 'comment' AND json_extract(c.data, '$.author') = +i.external_id
      JOIN tracker_items p ON p.account_id = a.id AND p.kind = 'issue' AND p.external_id = c.parent_id
      WHERE i.id = new.identity_id ON CONFLICT DO NOTHING;
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id)
    SELECT 'post', cp.id FROM identities i JOIN accounts a ON a.provider = i.provider
      JOIN content_authors u ON u.account_id = a.id
        AND replace(replace(a.external_id, '%', '%25'), '/', '%2F') || '/author/'
          || replace(replace(u.external_id, '%', '%25'), '/', '%2F') = i.external_id
      JOIN content_posts cp ON cp.account_id = a.id
      WHERE i.id = new.identity_id AND EXISTS (SELECT 1 FROM json_each(cp.data, '$.authors') au WHERE au.value = u.external_id) ON CONFLICT DO NOTHING;
END;
