-- Tracker users and code actors are people (`source-people.ts`): an issue's creator, assignee and commenters, and a
-- change's author, merger, reviewers and commenters take part in it (`involvement-queue.ts`). A comment, review or
-- change comment queues the issue or change it belongs to. An update queues only when a column the arms read moved:
-- a sync writes every column of every row it reads.
CREATE INDEX tracker_items_by_creator ON tracker_items (account_id, json_extract(data, '$.creator'))
  WHERE kind = 'issue';
--> statement-breakpoint
CREATE INDEX tracker_items_by_assignee ON tracker_items (account_id, json_extract(data, '$.assignee'))
  WHERE kind = 'issue';
--> statement-breakpoint
CREATE INDEX tracker_items_by_author ON tracker_items (account_id, json_extract(data, '$.author'))
  WHERE kind = 'comment';
--> statement-breakpoint
CREATE TRIGGER involvement_tracker_item_ai AFTER INSERT ON tracker_items WHEN new.kind IN ('issue', 'comment') BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'tracker_item', new.id WHERE new.kind = 'issue';
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'tracker_item', id FROM tracker_items
    WHERE new.kind = 'comment' AND account_id = new.account_id AND kind = 'issue' AND external_id = new.parent_id;
END;
--> statement-breakpoint
CREATE TRIGGER involvement_tracker_item_au AFTER UPDATE OF data, deleted_at, out_of_scope_at, source_created_at,
  source_updated_at, parent_id ON tracker_items
  WHEN new.kind IN ('issue', 'comment') AND (old.data IS NOT new.data OR old.deleted_at IS NOT new.deleted_at
    OR old.out_of_scope_at IS NOT new.out_of_scope_at OR old.source_created_at IS NOT new.source_created_at
    OR old.source_updated_at IS NOT new.source_updated_at OR old.parent_id IS NOT new.parent_id) BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'tracker_item', new.id WHERE new.kind = 'issue';
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'tracker_item', id FROM tracker_items
    WHERE new.kind = 'comment' AND account_id = new.account_id AND kind = 'issue'
      AND external_id IN (old.parent_id, new.parent_id);
END;
--> statement-breakpoint
CREATE TRIGGER involvement_tracker_item_ad AFTER DELETE ON tracker_items WHEN old.kind IN ('issue', 'comment') BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'tracker_item', old.id WHERE old.kind = 'issue';
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'tracker_item', id FROM tracker_items
    WHERE old.kind = 'comment' AND account_id = old.account_id AND kind = 'issue' AND external_id = old.parent_id;
END;
--> statement-breakpoint
CREATE TRIGGER involvement_code_change_ai AFTER INSERT ON code_changes BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('code_change', new.id);
END;
--> statement-breakpoint
CREATE TRIGGER involvement_code_change_au AFTER UPDATE OF author_identity_id, merged_by_identity_id, deleted_at,
  external_created_at, merged_at ON code_changes
  WHEN old.author_identity_id IS NOT new.author_identity_id OR old.merged_by_identity_id IS NOT new.merged_by_identity_id
    OR old.deleted_at IS NOT new.deleted_at OR old.external_created_at IS NOT new.external_created_at
    OR old.merged_at IS NOT new.merged_at BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('code_change', new.id);
END;
--> statement-breakpoint
CREATE TRIGGER involvement_code_change_ad AFTER DELETE ON code_changes BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('code_change', old.id);
END;
--> statement-breakpoint
CREATE TRIGGER involvement_code_review_ai AFTER INSERT ON code_reviews BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('code_change', new.change_id);
END;
--> statement-breakpoint
CREATE TRIGGER involvement_code_review_au AFTER UPDATE OF author_identity_id, deleted_at, change_id, submitted_at
  ON code_reviews
  WHEN old.author_identity_id IS NOT new.author_identity_id OR old.deleted_at IS NOT new.deleted_at
    OR old.change_id IS NOT new.change_id OR old.submitted_at IS NOT new.submitted_at BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('code_change', old.change_id);
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('code_change', new.change_id);
END;
--> statement-breakpoint
CREATE TRIGGER involvement_code_review_ad AFTER DELETE ON code_reviews BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('code_change', old.change_id);
END;
--> statement-breakpoint
CREATE TRIGGER involvement_code_comment_ai AFTER INSERT ON code_comments
  WHEN new.commentable_type = 'code_change' AND new.commentable_id IS NOT NULL BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('code_change', new.commentable_id);
END;
--> statement-breakpoint
CREATE TRIGGER involvement_code_comment_au AFTER UPDATE OF author_identity_id, deleted_at, commentable_type,
  commentable_id, external_created_at ON code_comments
  WHEN old.author_identity_id IS NOT new.author_identity_id OR old.deleted_at IS NOT new.deleted_at
    OR old.commentable_type IS NOT new.commentable_type OR old.commentable_id IS NOT new.commentable_id
    OR old.external_created_at IS NOT new.external_created_at BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'code_change', old.commentable_id
    WHERE old.commentable_type = 'code_change' AND old.commentable_id IS NOT NULL;
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'code_change', new.commentable_id
    WHERE new.commentable_type = 'code_change' AND new.commentable_id IS NOT NULL;
END;
--> statement-breakpoint
CREATE TRIGGER involvement_code_comment_ad AFTER DELETE ON code_comments
  WHEN old.commentable_type = 'code_change' AND old.commentable_id IS NOT NULL BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('code_change', old.commentable_id);
END;
--> statement-breakpoint
DROP TRIGGER involvement_account_scope;
--> statement-breakpoint
CREATE TRIGGER involvement_account_scope AFTER UPDATE OF scope ON accounts WHEN old.scope IS NOT new.scope BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'chat', id FROM chats WHERE account_id = new.id;
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'message', id FROM messages WHERE account_id = new.id;
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'meeting', id FROM meetings WHERE account_id = new.id;
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'email', id FROM emails WHERE account_id = new.id;
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'tracker_item', id FROM tracker_items
    WHERE account_id = new.id AND kind = 'issue';
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'code_change', id FROM code_changes
    WHERE account_id = new.id;
END;
--> statement-breakpoint
DROP TRIGGER involvement_identity_link_ai;
--> statement-breakpoint
-- A code actor's or tracker user's identity is found through its account's provider, so an identity of a messenger
-- reads no code or tracker rows; a tracker row's people are found through the indexes above.
CREATE TRIGGER involvement_identity_link_ai AFTER INSERT ON identity_links BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'message', id FROM messages WHERE sender_identity_id = new.identity_id;
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'chat', chat_id FROM chat_members WHERE identity_id = new.identity_id;
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'meeting', meeting_id FROM meeting_participants WHERE identity_id = new.identity_id;
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'email', id FROM emails WHERE from_identity_id = new.identity_id;
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'email', email_id FROM email_recipients WHERE identity_id = new.identity_id;
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT from_type, from_id FROM links WHERE to_type = 'identity' AND to_id = new.identity_id;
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
      WHERE i.id = new.identity_id AND cm.commentable_type = 'code_change' AND cm.commentable_id IS NOT NULL;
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
      WHERE i.id = new.identity_id;
END;
--> statement-breakpoint
INSERT OR IGNORE INTO store_settings (key, value, at)
SELECT 'source_people_to_fill', '1', unixepoch() * 1000
WHERE EXISTS (SELECT 1 FROM tracker_items WHERE kind = 'user')
  OR EXISTS (SELECT 1 FROM code_identities WHERE kind IN ('user', 'bot'));
