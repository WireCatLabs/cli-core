import type { MemoryRanker } from "./memories.js"
import { type Corpus, searchCorpus } from "./note-search.js"
import type { StoreContext } from "./open.js"

/** The fields a memory is searched by; `scope:` and the subject narrow it beside the query. */
export const MEMORY_FIELDS = ["text", "exact", "body"] as const

/** Memories as one more corpus of the notes' query language: bm25, word starts, stems, phrases, OR, NOT, patterns. */
const MEMORY_CORPUS: Corpus = {
  type: "memory",
  noun: "memory",
  nouns: "memories",
  fields: MEMORY_FIELDS,
  view:
    "(SELECT id, NULL AS folder_id, NULL AS path, NULL AS title, body AS text, NULL AS metadata, updated_at AS at, " +
    "deleted_at, status FROM memories)",
  words: "memory_words",
  stems: "memory_stems",
}

/** How `store.memories` ranks: the corpus search notes and events use, kept apart so memories.ts stays light. */
export const memoryRanker =
  (context: StoreContext): MemoryRanker =>
  (query) =>
    searchCorpus(context, query, MEMORY_CORPUS)
