### Added

- **A complete import deletes what the source no longer has.** `ingest`, `ingestLines` and `ingestLinkedin` take
  `complete: { types, since }` when the envelope is everything the source holds of those record types: each record
  stored before `since` that it did not list is deleted as a sent `delete` is, counted in the receipt's `unlisted`. A
  type is held, and `held` says why, when a record was refused or could not be read, when the envelope listed none of
  it, or when more than half of ten or more would go, until `allowDeletions` (`sync --allow-deletions <count>`) covers
  the count. Before, a message or connection removed at the source stayed in the store for good
  ([records envelope](../docs/storage/records-envelope.md#a-complete-import)).
