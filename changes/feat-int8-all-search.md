### Fixed

- **Every search by meaning ranks by the int8 vector index first, then rescores by the full vectors.** Memories,
  calendar events, records (payments, transactions, tasks, people), document pictures, meeting transcripts
  (`search meetings`, `search all`), and notes and messages ranked among a filter's own (more than 4,096 vectors)
  now search the index that messages, mail and notes already used, instead of reading every full vector: recall@10
  1.000 against the scan on synthetic vectors. No store migration: the index already held every kind. Until a
  model's index is full, and under a filter that keeps too few rows for the index to answer, each search scans as
  before. `meetingVectors.ranked` with the index ranks the whole selection, so `maxChunks` bounds only the scan; a
  filtered `search notes` answered by the index counts meaning hits up to its depth, as an unfiltered one does
  ([how search works](../docs/storage/search-indexes.md)).
