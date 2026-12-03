### Added

- **A complete import deletes what the source no longer has.** `ingest`, `ingestLines`, `ingestLinkedin` and the
  other converters take `{ complete: true }` when the envelope is everything the source holds for the account, as a
  full snapshot is: each live record of the account it did not list is deleted as a sent `delete` is, counted in the
  receipt's `unlisted`. The sync guard holds the sweep when a record was refused, when the envelope listed none, or
  when it would delete more than half of ten or more, until `allowDeletions` (`sync --allow-deletions <count>`) covers
  it; the receipt's `held` says why. Before, a message or connection removed at the source stayed in the store for
  good ([records envelope](../docs/storage/records-envelope.md#a-complete-import)).
