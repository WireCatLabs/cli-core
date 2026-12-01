-- One contentless word index per code corpus, rowid = the row's id, the shape of tracker_item_words: each kind keeps
-- its own candidates, and commit messages never crowd out changes.
CREATE VIRTUAL TABLE code_repository_words USING fts5(
  normalized_text,
  content = '', contentless_delete = 1,
  tokenize = 'unicode61 remove_diacritics 2', prefix = '3');--> statement-breakpoint
CREATE VIRTUAL TABLE code_repository_words_vocab USING fts5vocab(code_repository_words, 'col');--> statement-breakpoint
CREATE TRIGGER code_repository_words_ai AFTER INSERT ON code_repositories WHEN new.normalized_text <> '' BEGIN
  INSERT INTO code_repository_words (rowid, normalized_text) VALUES (new.id, new.normalized_text);
END;--> statement-breakpoint
CREATE TRIGGER code_repository_words_au AFTER UPDATE OF normalized_text ON code_repositories
  WHEN old.normalized_text IS NOT new.normalized_text BEGIN
  DELETE FROM code_repository_words WHERE rowid = old.id;
  INSERT INTO code_repository_words (rowid, normalized_text)
    SELECT new.id, new.normalized_text WHERE new.normalized_text <> '';
END;--> statement-breakpoint
CREATE TRIGGER code_repository_words_ad AFTER DELETE ON code_repositories BEGIN
  DELETE FROM code_repository_words WHERE rowid = old.id;
END;--> statement-breakpoint
CREATE VIRTUAL TABLE code_revision_words USING fts5(
  normalized_text,
  content = '', contentless_delete = 1,
  tokenize = 'unicode61 remove_diacritics 2', prefix = '3');--> statement-breakpoint
CREATE VIRTUAL TABLE code_revision_words_vocab USING fts5vocab(code_revision_words, 'col');--> statement-breakpoint
CREATE TRIGGER code_revision_words_ai AFTER INSERT ON code_revisions WHEN new.normalized_text <> '' BEGIN
  INSERT INTO code_revision_words (rowid, normalized_text) VALUES (new.id, new.normalized_text);
END;--> statement-breakpoint
CREATE TRIGGER code_revision_words_au AFTER UPDATE OF normalized_text ON code_revisions
  WHEN old.normalized_text IS NOT new.normalized_text BEGIN
  DELETE FROM code_revision_words WHERE rowid = old.id;
  INSERT INTO code_revision_words (rowid, normalized_text)
    SELECT new.id, new.normalized_text WHERE new.normalized_text <> '';
END;--> statement-breakpoint
CREATE TRIGGER code_revision_words_ad AFTER DELETE ON code_revisions BEGIN
  DELETE FROM code_revision_words WHERE rowid = old.id;
END;--> statement-breakpoint
CREATE VIRTUAL TABLE code_change_words USING fts5(
  normalized_text,
  content = '', contentless_delete = 1,
  tokenize = 'unicode61 remove_diacritics 2', prefix = '3');--> statement-breakpoint
CREATE VIRTUAL TABLE code_change_words_vocab USING fts5vocab(code_change_words, 'col');--> statement-breakpoint
CREATE TRIGGER code_change_words_ai AFTER INSERT ON code_changes WHEN new.normalized_text <> '' BEGIN
  INSERT INTO code_change_words (rowid, normalized_text) VALUES (new.id, new.normalized_text);
END;--> statement-breakpoint
CREATE TRIGGER code_change_words_au AFTER UPDATE OF normalized_text ON code_changes
  WHEN old.normalized_text IS NOT new.normalized_text BEGIN
  DELETE FROM code_change_words WHERE rowid = old.id;
  INSERT INTO code_change_words (rowid, normalized_text)
    SELECT new.id, new.normalized_text WHERE new.normalized_text <> '';
END;--> statement-breakpoint
CREATE TRIGGER code_change_words_ad AFTER DELETE ON code_changes BEGIN
  DELETE FROM code_change_words WHERE rowid = old.id;
END;--> statement-breakpoint
CREATE VIRTUAL TABLE code_review_words USING fts5(
  normalized_text,
  content = '', contentless_delete = 1,
  tokenize = 'unicode61 remove_diacritics 2', prefix = '3');--> statement-breakpoint
CREATE VIRTUAL TABLE code_review_words_vocab USING fts5vocab(code_review_words, 'col');--> statement-breakpoint
CREATE TRIGGER code_review_words_ai AFTER INSERT ON code_reviews WHEN new.normalized_text <> '' BEGIN
  INSERT INTO code_review_words (rowid, normalized_text) VALUES (new.id, new.normalized_text);
END;--> statement-breakpoint
CREATE TRIGGER code_review_words_au AFTER UPDATE OF normalized_text ON code_reviews
  WHEN old.normalized_text IS NOT new.normalized_text BEGIN
  DELETE FROM code_review_words WHERE rowid = old.id;
  INSERT INTO code_review_words (rowid, normalized_text)
    SELECT new.id, new.normalized_text WHERE new.normalized_text <> '';
END;--> statement-breakpoint
CREATE TRIGGER code_review_words_ad AFTER DELETE ON code_reviews BEGIN
  DELETE FROM code_review_words WHERE rowid = old.id;
END;--> statement-breakpoint
CREATE VIRTUAL TABLE code_comment_words USING fts5(
  normalized_text,
  content = '', contentless_delete = 1,
  tokenize = 'unicode61 remove_diacritics 2', prefix = '3');--> statement-breakpoint
CREATE VIRTUAL TABLE code_comment_words_vocab USING fts5vocab(code_comment_words, 'col');--> statement-breakpoint
CREATE TRIGGER code_comment_words_ai AFTER INSERT ON code_comments WHEN new.normalized_text <> '' BEGIN
  INSERT INTO code_comment_words (rowid, normalized_text) VALUES (new.id, new.normalized_text);
END;--> statement-breakpoint
CREATE TRIGGER code_comment_words_au AFTER UPDATE OF normalized_text ON code_comments
  WHEN old.normalized_text IS NOT new.normalized_text BEGIN
  DELETE FROM code_comment_words WHERE rowid = old.id;
  INSERT INTO code_comment_words (rowid, normalized_text)
    SELECT new.id, new.normalized_text WHERE new.normalized_text <> '';
END;--> statement-breakpoint
CREATE TRIGGER code_comment_words_ad AFTER DELETE ON code_comments BEGIN
  DELETE FROM code_comment_words WHERE rowid = old.id;
END;--> statement-breakpoint
CREATE VIRTUAL TABLE code_release_words USING fts5(
  normalized_text,
  content = '', contentless_delete = 1,
  tokenize = 'unicode61 remove_diacritics 2', prefix = '3');--> statement-breakpoint
CREATE VIRTUAL TABLE code_release_words_vocab USING fts5vocab(code_release_words, 'col');--> statement-breakpoint
CREATE TRIGGER code_release_words_ai AFTER INSERT ON code_releases WHEN new.normalized_text <> '' BEGIN
  INSERT INTO code_release_words (rowid, normalized_text) VALUES (new.id, new.normalized_text);
END;--> statement-breakpoint
CREATE TRIGGER code_release_words_au AFTER UPDATE OF normalized_text ON code_releases
  WHEN old.normalized_text IS NOT new.normalized_text BEGIN
  DELETE FROM code_release_words WHERE rowid = old.id;
  INSERT INTO code_release_words (rowid, normalized_text)
    SELECT new.id, new.normalized_text WHERE new.normalized_text <> '';
END;--> statement-breakpoint
CREATE TRIGGER code_release_words_ad AFTER DELETE ON code_releases BEGIN
  DELETE FROM code_release_words WHERE rowid = old.id;
END;--> statement-breakpoint
-- Trigram indexes over change titles and repository names, external content as tracker_item_titles_fts.
CREATE VIRTUAL TABLE code_change_titles_fts USING fts5(title, content='code_changes', content_rowid='id', tokenize='trigram');
--> statement-breakpoint
CREATE TRIGGER code_change_titles_fts_ai AFTER INSERT ON code_changes BEGIN
  INSERT INTO code_change_titles_fts (rowid, title) VALUES (new.id, new.title);
END;
--> statement-breakpoint
CREATE TRIGGER code_change_titles_fts_au AFTER UPDATE OF title ON code_changes BEGIN
  INSERT INTO code_change_titles_fts (code_change_titles_fts, rowid, title) VALUES ('delete', old.id, old.title);
  INSERT INTO code_change_titles_fts (rowid, title) VALUES (new.id, new.title);
END;
--> statement-breakpoint
CREATE TRIGGER code_change_titles_fts_ad AFTER DELETE ON code_changes BEGIN
  INSERT INTO code_change_titles_fts (code_change_titles_fts, rowid, title) VALUES ('delete', old.id, old.title);
END;
--> statement-breakpoint
CREATE VIRTUAL TABLE code_repository_names_fts USING fts5(full_name, content='code_repositories', content_rowid='id', tokenize='trigram');
--> statement-breakpoint
CREATE TRIGGER code_repository_names_fts_ai AFTER INSERT ON code_repositories BEGIN
  INSERT INTO code_repository_names_fts (rowid, full_name) VALUES (new.id, new.full_name);
END;
--> statement-breakpoint
CREATE TRIGGER code_repository_names_fts_au AFTER UPDATE OF full_name ON code_repositories BEGIN
  INSERT INTO code_repository_names_fts (code_repository_names_fts, rowid, full_name) VALUES ('delete', old.id, old.full_name);
  INSERT INTO code_repository_names_fts (rowid, full_name) VALUES (new.id, new.full_name);
END;
--> statement-breakpoint
CREATE TRIGGER code_repository_names_fts_ad AFTER DELETE ON code_repositories BEGIN
  INSERT INTO code_repository_names_fts (code_repository_names_fts, rowid, full_name) VALUES ('delete', old.id, old.full_name);
END;
