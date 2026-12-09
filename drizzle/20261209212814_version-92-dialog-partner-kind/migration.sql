-- A private chat that records no members ties the person whose id names it (`person-ties.ts`, as contacts read it
-- since 3.20.5), so the chat's arrival or a change of its kind clears that person's stored kind: no member or sender
-- trigger fires for a partner the owner only wrote to. The update clears the kinds a store worked out before.
CREATE TRIGGER person_kind_dialog_partner_ai AFTER INSERT ON chats
WHEN NEW.kind = 'dialog' BEGIN
  UPDATE persons SET kind = NULL WHERE kind IS NOT NULL AND id IN (SELECT l.person_id FROM identities i
    JOIN identity_links l ON l.identity_id = i.id
    WHERE i.provider = (SELECT provider FROM accounts WHERE id = NEW.account_id) AND i.external_id = NEW.external_id);
END;
--> statement-breakpoint
CREATE TRIGGER person_kind_dialog_partner_au AFTER UPDATE OF kind, external_id ON chats
WHEN (OLD.kind IS NOT NEW.kind OR OLD.external_id IS NOT NEW.external_id) AND 'dialog' IN (OLD.kind, NEW.kind) BEGIN
  UPDATE persons SET kind = NULL WHERE kind IS NOT NULL AND id IN (SELECT l.person_id FROM identities i
    JOIN identity_links l ON l.identity_id = i.id
    WHERE i.provider = (SELECT provider FROM accounts WHERE id = NEW.account_id)
      AND i.external_id IN (OLD.external_id, NEW.external_id));
END;
--> statement-breakpoint
UPDATE persons SET kind = NULL WHERE kind = 'stranger' AND id IN (SELECT l.person_id FROM chats c
  JOIN accounts a ON a.id = c.account_id
  JOIN identities i ON i.provider = a.provider AND i.external_id = c.external_id
  JOIN identity_links l ON l.identity_id = i.id
  WHERE c.kind = 'dialog' AND NOT EXISTS (SELECT 1 FROM chat_members m WHERE m.chat_id = c.id));
--> statement-breakpoint
-- A calendar's account has seen the people of its events from now on; an incremental sync never saves the old ones
-- again, so they are recorded here.
INSERT INTO account_identities (account_id, identity_id, created_at, updated_at)
  SELECT DISTINCT k.account_id, p.identity_id, unixepoch() * 1000, unixepoch() * 1000
  FROM calendar_entry_participants p JOIN calendar_entries e ON e.id = p.entry_id JOIN calendars k ON k.id = e.calendar_id
  WHERE p.identity_id IS NOT NULL AND p.self IS NOT 1 AND p.resource IS NOT 1
  UNION SELECT k.account_id, e.organizer_identity_id, unixepoch() * 1000, unixepoch() * 1000
  FROM calendar_entries e JOIN calendars k ON k.id = e.calendar_id WHERE e.organizer_identity_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM calendar_entry_participants s
      WHERE s.entry_id = e.id AND s.self = 1 AND s.identity_id = e.organizer_identity_id)
  ON CONFLICT DO NOTHING;
