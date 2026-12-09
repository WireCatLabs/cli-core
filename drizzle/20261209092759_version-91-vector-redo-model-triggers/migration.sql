-- A changed vector names its model, so only that model's index re-derives the chunk's rows (`vector-index.ts`, whose
-- version 91 hook gives each index's trigger the filter). Chunk, message, chat and attachment changes name none and
-- reach every model, as before. An older build's index trigger has no filter and still sees every redo.
DROP TRIGGER vector_index_embedding_ai;
--> statement-breakpoint
CREATE TRIGGER vector_index_embedding_ai AFTER INSERT ON embeddings
  WHEN EXISTS (SELECT 1 FROM vector_indexes WHERE model = new.model) BEGIN
  INSERT INTO vector_index_redo (chunk_id, model) SELECT id, new.model FROM chunks WHERE content_hash = new.content_hash;
  DELETE FROM vector_index_redo;
END;
--> statement-breakpoint
DROP TRIGGER vector_index_embedding_ad;
--> statement-breakpoint
CREATE TRIGGER vector_index_embedding_ad AFTER DELETE ON embeddings
  WHEN EXISTS (SELECT 1 FROM vector_indexes WHERE model = old.model) BEGIN
  INSERT INTO vector_index_redo (chunk_id, model) SELECT id, old.model FROM chunks WHERE content_hash = old.content_hash;
  DELETE FROM vector_index_redo;
END;
--> statement-breakpoint
DROP TRIGGER vector_index_embedding_au;
--> statement-breakpoint
CREATE TRIGGER vector_index_embedding_au AFTER UPDATE OF model, content_hash, vector ON embeddings BEGIN
  INSERT INTO vector_index_redo (chunk_id, model)
    SELECT id, CASE WHEN old.model = new.model THEN new.model END FROM chunks
    WHERE content_hash = old.content_hash OR content_hash = new.content_hash;
  DELETE FROM vector_index_redo;
END;
