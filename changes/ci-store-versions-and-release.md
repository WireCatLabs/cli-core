### Added

- **`readsAsIs` and `rollBackTo` from `@wirecat/cli-core/testing`.** A CLI's store test asks `readsAsIs()` for the
  version a read-only open reads as it is, and rolls a store back with `rollBackTo(database, version)`, instead of a
  store version written in the test or its own copy of the rollback. zoom-cli's copy broke on version 83 and stopped
  the 3.8.7 release ([COORDINATION.md](../docs/dev/COORDINATION.md#store-migrations)).
