-- NEED-167 A: a 3+ letter piece inside any title or name matches. One trigram index per title column, as chats_fts:
-- external content, so the rowid is the row's id and the index holds no copy of the text; kept by triggers and
-- filled by 'rebuild' here. The tokenizer folds case itself, Cyrillic too; ё and е are asked both ways at query time.
CREATE VIRTUAL TABLE document_titles_fts USING fts5(title, file_name, content='documents', content_rowid='id', tokenize='trigram');
--> statement-breakpoint
CREATE TRIGGER document_titles_fts_ai AFTER INSERT ON documents BEGIN
  INSERT INTO document_titles_fts (rowid, title, file_name) VALUES (new.id, new.title, new.file_name);
END;
--> statement-breakpoint
CREATE TRIGGER document_titles_fts_au AFTER UPDATE OF title, file_name ON documents BEGIN
  INSERT INTO document_titles_fts (document_titles_fts, rowid, title, file_name) VALUES ('delete', old.id, old.title, old.file_name);
  INSERT INTO document_titles_fts (rowid, title, file_name) VALUES (new.id, new.title, new.file_name);
END;
--> statement-breakpoint
CREATE TRIGGER document_titles_fts_ad AFTER DELETE ON documents BEGIN
  INSERT INTO document_titles_fts (document_titles_fts, rowid, title, file_name) VALUES ('delete', old.id, old.title, old.file_name);
END;
--> statement-breakpoint
INSERT INTO document_titles_fts (document_titles_fts) VALUES ('rebuild');
--> statement-breakpoint
CREATE VIRTUAL TABLE note_titles_fts USING fts5(title, content='notes', content_rowid='id', tokenize='trigram');
--> statement-breakpoint
CREATE TRIGGER note_titles_fts_ai AFTER INSERT ON notes BEGIN
  INSERT INTO note_titles_fts (rowid, title) VALUES (new.id, new.title);
END;
--> statement-breakpoint
CREATE TRIGGER note_titles_fts_au AFTER UPDATE OF title ON notes BEGIN
  INSERT INTO note_titles_fts (note_titles_fts, rowid, title) VALUES ('delete', old.id, old.title);
  INSERT INTO note_titles_fts (rowid, title) VALUES (new.id, new.title);
END;
--> statement-breakpoint
CREATE TRIGGER note_titles_fts_ad AFTER DELETE ON notes BEGIN
  INSERT INTO note_titles_fts (note_titles_fts, rowid, title) VALUES ('delete', old.id, old.title);
END;
--> statement-breakpoint
INSERT INTO note_titles_fts (note_titles_fts) VALUES ('rebuild');
--> statement-breakpoint
CREATE VIRTUAL TABLE email_subjects_fts USING fts5(subject, content='emails', content_rowid='id', tokenize='trigram');
--> statement-breakpoint
CREATE TRIGGER email_subjects_fts_ai AFTER INSERT ON emails BEGIN
  INSERT INTO email_subjects_fts (rowid, subject) VALUES (new.id, new.subject);
END;
--> statement-breakpoint
CREATE TRIGGER email_subjects_fts_au AFTER UPDATE OF subject ON emails BEGIN
  INSERT INTO email_subjects_fts (email_subjects_fts, rowid, subject) VALUES ('delete', old.id, old.subject);
  INSERT INTO email_subjects_fts (rowid, subject) VALUES (new.id, new.subject);
END;
--> statement-breakpoint
CREATE TRIGGER email_subjects_fts_ad AFTER DELETE ON emails BEGIN
  INSERT INTO email_subjects_fts (email_subjects_fts, rowid, subject) VALUES ('delete', old.id, old.subject);
END;
--> statement-breakpoint
INSERT INTO email_subjects_fts (email_subjects_fts) VALUES ('rebuild');
--> statement-breakpoint
CREATE VIRTUAL TABLE event_titles_fts USING fts5(title, content='events', content_rowid='id', tokenize='trigram');
--> statement-breakpoint
CREATE TRIGGER event_titles_fts_ai AFTER INSERT ON events BEGIN
  INSERT INTO event_titles_fts (rowid, title) VALUES (new.id, new.title);
END;
--> statement-breakpoint
CREATE TRIGGER event_titles_fts_au AFTER UPDATE OF title ON events BEGIN
  INSERT INTO event_titles_fts (event_titles_fts, rowid, title) VALUES ('delete', old.id, old.title);
  INSERT INTO event_titles_fts (rowid, title) VALUES (new.id, new.title);
END;
--> statement-breakpoint
CREATE TRIGGER event_titles_fts_ad AFTER DELETE ON events BEGIN
  INSERT INTO event_titles_fts (event_titles_fts, rowid, title) VALUES ('delete', old.id, old.title);
END;
--> statement-breakpoint
INSERT INTO event_titles_fts (event_titles_fts) VALUES ('rebuild');
--> statement-breakpoint
CREATE VIRTUAL TABLE meeting_titles_fts USING fts5(title, content='meetings', content_rowid='id', tokenize='trigram');
--> statement-breakpoint
CREATE TRIGGER meeting_titles_fts_ai AFTER INSERT ON meetings BEGIN
  INSERT INTO meeting_titles_fts (rowid, title) VALUES (new.id, new.title);
END;
--> statement-breakpoint
CREATE TRIGGER meeting_titles_fts_au AFTER UPDATE OF title ON meetings BEGIN
  INSERT INTO meeting_titles_fts (meeting_titles_fts, rowid, title) VALUES ('delete', old.id, old.title);
  INSERT INTO meeting_titles_fts (rowid, title) VALUES (new.id, new.title);
END;
--> statement-breakpoint
CREATE TRIGGER meeting_titles_fts_ad AFTER DELETE ON meetings BEGIN
  INSERT INTO meeting_titles_fts (meeting_titles_fts, rowid, title) VALUES ('delete', old.id, old.title);
END;
--> statement-breakpoint
INSERT INTO meeting_titles_fts (meeting_titles_fts) VALUES ('rebuild');
--> statement-breakpoint
CREATE VIRTUAL TABLE attachment_names_fts USING fts5(name, title, content='attachments', content_rowid='id', tokenize='trigram');
--> statement-breakpoint
CREATE TRIGGER attachment_names_fts_ai AFTER INSERT ON attachments BEGIN
  INSERT INTO attachment_names_fts (rowid, name, title) VALUES (new.id, new.name, new.title);
END;
--> statement-breakpoint
CREATE TRIGGER attachment_names_fts_au AFTER UPDATE OF name, title ON attachments BEGIN
  INSERT INTO attachment_names_fts (attachment_names_fts, rowid, name, title) VALUES ('delete', old.id, old.name, old.title);
  INSERT INTO attachment_names_fts (rowid, name, title) VALUES (new.id, new.name, new.title);
END;
--> statement-breakpoint
CREATE TRIGGER attachment_names_fts_ad AFTER DELETE ON attachments BEGIN
  INSERT INTO attachment_names_fts (attachment_names_fts, rowid, name, title) VALUES ('delete', old.id, old.name, old.title);
END;
--> statement-breakpoint
INSERT INTO attachment_names_fts (attachment_names_fts) VALUES ('rebuild');
--> statement-breakpoint
CREATE VIRTUAL TABLE file_names_fts USING fts5(name, content='files', content_rowid='id', tokenize='trigram');
--> statement-breakpoint
CREATE TRIGGER file_names_fts_ai AFTER INSERT ON files BEGIN
  INSERT INTO file_names_fts (rowid, name) VALUES (new.id, new.name);
END;
--> statement-breakpoint
CREATE TRIGGER file_names_fts_au AFTER UPDATE OF name ON files BEGIN
  INSERT INTO file_names_fts (file_names_fts, rowid, name) VALUES ('delete', old.id, old.name);
  INSERT INTO file_names_fts (rowid, name) VALUES (new.id, new.name);
END;
--> statement-breakpoint
CREATE TRIGGER file_names_fts_ad AFTER DELETE ON files BEGIN
  INSERT INTO file_names_fts (file_names_fts, rowid, name) VALUES ('delete', old.id, old.name);
END;
--> statement-breakpoint
INSERT INTO file_names_fts (file_names_fts) VALUES ('rebuild');
--> statement-breakpoint
CREATE VIRTUAL TABLE task_titles_fts USING fts5(title, content='tasks', content_rowid='id', tokenize='trigram');
--> statement-breakpoint
CREATE TRIGGER task_titles_fts_ai AFTER INSERT ON tasks BEGIN
  INSERT INTO task_titles_fts (rowid, title) VALUES (new.id, new.title);
END;
--> statement-breakpoint
CREATE TRIGGER task_titles_fts_au AFTER UPDATE OF title ON tasks BEGIN
  INSERT INTO task_titles_fts (task_titles_fts, rowid, title) VALUES ('delete', old.id, old.title);
  INSERT INTO task_titles_fts (rowid, title) VALUES (new.id, new.title);
END;
--> statement-breakpoint
CREATE TRIGGER task_titles_fts_ad AFTER DELETE ON tasks BEGIN
  INSERT INTO task_titles_fts (task_titles_fts, rowid, title) VALUES ('delete', old.id, old.title);
END;
--> statement-breakpoint
INSERT INTO task_titles_fts (task_titles_fts) VALUES ('rebuild');
--> statement-breakpoint
CREATE VIRTUAL TABLE tracker_item_titles_fts USING fts5(title, content='tracker_items', content_rowid='id', tokenize='trigram');
--> statement-breakpoint
CREATE TRIGGER tracker_item_titles_fts_ai AFTER INSERT ON tracker_items BEGIN
  INSERT INTO tracker_item_titles_fts (rowid, title) VALUES (new.id, new.title);
END;
--> statement-breakpoint
CREATE TRIGGER tracker_item_titles_fts_au AFTER UPDATE OF title ON tracker_items BEGIN
  INSERT INTO tracker_item_titles_fts (tracker_item_titles_fts, rowid, title) VALUES ('delete', old.id, old.title);
  INSERT INTO tracker_item_titles_fts (rowid, title) VALUES (new.id, new.title);
END;
--> statement-breakpoint
CREATE TRIGGER tracker_item_titles_fts_ad AFTER DELETE ON tracker_items BEGIN
  INSERT INTO tracker_item_titles_fts (tracker_item_titles_fts, rowid, title) VALUES ('delete', old.id, old.title);
END;
--> statement-breakpoint
INSERT INTO tracker_item_titles_fts (tracker_item_titles_fts) VALUES ('rebuild');
--> statement-breakpoint
CREATE VIRTUAL TABLE person_names_fts USING fts5(name, content='persons', content_rowid='id', tokenize='trigram');
--> statement-breakpoint
CREATE TRIGGER person_names_fts_ai AFTER INSERT ON persons BEGIN
  INSERT INTO person_names_fts (rowid, name) VALUES (new.id, new.name);
END;
--> statement-breakpoint
CREATE TRIGGER person_names_fts_au AFTER UPDATE OF name ON persons BEGIN
  INSERT INTO person_names_fts (person_names_fts, rowid, name) VALUES ('delete', old.id, old.name);
  INSERT INTO person_names_fts (rowid, name) VALUES (new.id, new.name);
END;
--> statement-breakpoint
CREATE TRIGGER person_names_fts_ad AFTER DELETE ON persons BEGIN
  INSERT INTO person_names_fts (person_names_fts, rowid, name) VALUES ('delete', old.id, old.name);
END;
--> statement-breakpoint
INSERT INTO person_names_fts (person_names_fts) VALUES ('rebuild');
