-- A content site's authors are people (`source-people.ts`) and take part in the posts they wrote
-- (`involvement-queue.ts`). An update queues only when a column the arm reads moved: a sync writes every column.
CREATE TRIGGER involvement_content_post_ai AFTER INSERT ON content_posts BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('post', new.id);
END;
--> statement-breakpoint
CREATE TRIGGER involvement_content_post_au AFTER UPDATE OF data, deleted_at, published_at, source_created_at,
  source_updated_at ON content_posts
  WHEN old.data IS NOT new.data OR old.deleted_at IS NOT new.deleted_at OR old.published_at IS NOT new.published_at
    OR old.source_created_at IS NOT new.source_created_at OR old.source_updated_at IS NOT new.source_updated_at BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('post', new.id);
END;
--> statement-breakpoint
CREATE TRIGGER involvement_content_post_ad AFTER DELETE ON content_posts BEGIN
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('post', old.id);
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
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id) SELECT 'post', id FROM content_posts
    WHERE account_id = new.id;
END;
--> statement-breakpoint
DROP TRIGGER involvement_identity_link_ai;
--> statement-breakpoint
-- A post names its authors in a JSON array, which no index holds: only the posts of the site whose author the
-- identity is are read (`<site>/author/<id>`, `contentAuthorIdentity`), so an identity of a messenger reads none.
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
  INSERT OR IGNORE INTO involvement_pending (indexable_type, id)
    SELECT 'post', cp.id FROM identities i JOIN accounts a ON a.provider = i.provider
      JOIN content_authors u ON u.account_id = a.id
        AND replace(replace(a.external_id, '%', '%25'), '/', '%2F') || '/author/'
          || replace(replace(u.external_id, '%', '%25'), '/', '%2F') = i.external_id
      JOIN content_posts cp ON cp.account_id = a.id
      WHERE i.id = new.identity_id AND EXISTS (SELECT 1 FROM json_each(cp.data, '$.authors') au WHERE au.value = u.external_id);
END;
--> statement-breakpoint
INSERT OR IGNORE INTO store_settings (key, value, at)
SELECT 'content_people_to_fill', '1', unixepoch() * 1000 WHERE EXISTS (SELECT 1 FROM content_authors);
