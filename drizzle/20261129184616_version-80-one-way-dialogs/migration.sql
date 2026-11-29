-- NEED-173 A: a private chat ties its people only once the owner wrote there. The first outgoing message of a dialog
-- and the loss of its last one change their kind; the triggers before this reset only the message's own sender.
-- Guarded to that first and last message, so a backfill of a long chat does not rescan it on every row.
CREATE TRIGGER person_kind_dialog_reply_ai AFTER INSERT ON messages
WHEN NEW.outgoing = 1 AND (SELECT kind FROM chats WHERE id = NEW.chat_id) = 'dialog'
  AND NOT EXISTS (SELECT 1 FROM messages o WHERE o.chat_id = NEW.chat_id AND o.outgoing = 1 AND o.id <> NEW.id) BEGIN
  UPDATE persons SET kind = NULL WHERE kind IS NOT NULL AND id IN (SELECT person_id FROM identity_links WHERE identity_id IN (SELECT identity_id FROM chat_members WHERE chat_id = NEW.chat_id UNION SELECT sender_identity_id FROM messages WHERE chat_id = NEW.chat_id AND outgoing IS NOT 1));
END;
--> statement-breakpoint
CREATE TRIGGER person_kind_dialog_reply_ad AFTER DELETE ON messages
WHEN OLD.outgoing = 1 AND (SELECT kind FROM chats WHERE id = OLD.chat_id) = 'dialog'
  AND NOT EXISTS (SELECT 1 FROM messages o WHERE o.chat_id = OLD.chat_id AND o.outgoing = 1) BEGIN
  UPDATE persons SET kind = NULL WHERE kind IS NOT NULL AND id IN (SELECT person_id FROM identity_links WHERE identity_id IN (SELECT identity_id FROM chat_members WHERE chat_id = OLD.chat_id UNION SELECT sender_identity_id FROM messages WHERE chat_id = OLD.chat_id AND outgoing IS NOT 1));
END;
--> statement-breakpoint
CREATE TRIGGER person_kind_dialog_reply_to_au AFTER UPDATE OF outgoing, chat_id ON messages
WHEN NEW.outgoing = 1 AND (OLD.outgoing IS NOT 1 OR OLD.chat_id IS NOT NEW.chat_id)
  AND (SELECT kind FROM chats WHERE id = NEW.chat_id) = 'dialog'
  AND NOT EXISTS (SELECT 1 FROM messages o WHERE o.chat_id = NEW.chat_id AND o.outgoing = 1 AND o.id <> NEW.id) BEGIN
  UPDATE persons SET kind = NULL WHERE kind IS NOT NULL AND id IN (SELECT person_id FROM identity_links WHERE identity_id IN (SELECT identity_id FROM chat_members WHERE chat_id = NEW.chat_id UNION SELECT sender_identity_id FROM messages WHERE chat_id = NEW.chat_id AND outgoing IS NOT 1));
END;
--> statement-breakpoint
CREATE TRIGGER person_kind_dialog_reply_from_au AFTER UPDATE OF outgoing, chat_id ON messages
WHEN OLD.outgoing = 1 AND (NEW.outgoing IS NOT 1 OR OLD.chat_id IS NOT NEW.chat_id)
  AND (SELECT kind FROM chats WHERE id = OLD.chat_id) = 'dialog'
  AND NOT EXISTS (SELECT 1 FROM messages o WHERE o.chat_id = OLD.chat_id AND o.outgoing = 1) BEGIN
  UPDATE persons SET kind = NULL WHERE kind IS NOT NULL AND id IN (SELECT person_id FROM identity_links WHERE identity_id IN (SELECT identity_id FROM chat_members WHERE chat_id = OLD.chat_id UNION SELECT sender_identity_id FROM messages WHERE chat_id = OLD.chat_id AND outgoing IS NOT 1));
END;
--> statement-breakpoint
-- The owner's alias or private note on an identity keeps its person out of strangers.
CREATE TRIGGER person_kind_alias_ai AFTER INSERT ON aliases WHEN NEW.aliasable_type = 'identity' BEGIN
  UPDATE persons SET kind = NULL WHERE kind IS NOT NULL AND id IN (SELECT person_id FROM identity_links WHERE identity_id = NEW.aliasable_id);
END;
--> statement-breakpoint
CREATE TRIGGER person_kind_alias_ad AFTER DELETE ON aliases WHEN OLD.aliasable_type = 'identity' BEGIN
  UPDATE persons SET kind = NULL WHERE kind IS NOT NULL AND id IN (SELECT person_id FROM identity_links WHERE identity_id = OLD.aliasable_id);
END;
--> statement-breakpoint
CREATE TRIGGER person_kind_alias_au AFTER UPDATE OF aliasable_type, aliasable_id, display ON aliases
WHEN (OLD.aliasable_type = 'identity' OR NEW.aliasable_type = 'identity')
  AND (OLD.aliasable_type IS NOT NEW.aliasable_type OR OLD.aliasable_id IS NOT NEW.aliasable_id OR OLD.display IS NOT NEW.display) BEGIN
  UPDATE persons SET kind = NULL WHERE kind IS NOT NULL AND id IN (SELECT person_id FROM identity_links WHERE identity_id IN (OLD.aliasable_id, NEW.aliasable_id));
END;
--> statement-breakpoint
CREATE TRIGGER person_kind_note_ai AFTER INSERT ON notes WHEN NEW.notable_type = 'identity' BEGIN
  UPDATE persons SET kind = NULL WHERE kind IS NOT NULL AND id IN (SELECT person_id FROM identity_links WHERE identity_id = NEW.notable_id);
END;
--> statement-breakpoint
CREATE TRIGGER person_kind_note_ad AFTER DELETE ON notes WHEN OLD.notable_type = 'identity' BEGIN
  UPDATE persons SET kind = NULL WHERE kind IS NOT NULL AND id IN (SELECT person_id FROM identity_links WHERE identity_id = OLD.notable_id);
END;
--> statement-breakpoint
CREATE TRIGGER person_kind_note_au AFTER UPDATE OF notable_type, notable_id, deleted_at ON notes
WHEN (OLD.notable_type = 'identity' OR NEW.notable_type = 'identity')
  AND (OLD.notable_type IS NOT NEW.notable_type OR OLD.notable_id IS NOT NEW.notable_id OR OLD.deleted_at IS NOT NEW.deleted_at) BEGIN
  UPDATE persons SET kind = NULL WHERE kind IS NOT NULL AND id IN (SELECT person_id FROM identity_links WHERE identity_id IN (OLD.notable_id, NEW.notable_id));
END;
