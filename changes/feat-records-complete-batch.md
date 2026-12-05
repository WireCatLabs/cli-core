### Added

- **A complete LinkedIn import deletes what LinkedIn no longer has (store version 90).** `ingestLinkedin` takes
  `complete: { since, allowDeletions? }` when its files are one whole archive or snapshot. Each record now remembers
  the files that listed it (`records.units`, additive). A record whose every file was read and lists it no more is
  deleted as a sent `delete` is. A file missing from the import deletes nothing, and a person a message still names
  stays when the connection is gone. A record the import refused is never deleted. The receipt's `sweep` counts, per
  file, what it no longer lists and what was deleted, and says why a file was held: a row it could not read, an empty
  list, or more than half of ten or more records gone, until `allowDeletions` covers the count. Before, a message or connection removed on LinkedIn stayed
  in the store for good ([records envelope](../docs/storage/records-envelope.md#a-complete-import)).
