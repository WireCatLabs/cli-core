### Fixed

- **`store.tracker.issueByKey` reads an index instead of every tracker row.** Store version 84 adds
  `tracker_items.key_folded`, a `VIRTUAL` generated column holding an issue's key in upper case, with the index
  `(account_id, key_folded) WHERE kind = 'issue'`. SQLite computes it, so rows an older build writes have it too and
  the migration rewrites nothing. `store repair` adds a missing `VIRTUAL` generated column in place
  ([TRACKER.md](../docs/dev/TRACKER.md#storetracker), [schema](../docs/storage/schema.md#tracker_items)).
