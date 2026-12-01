### Added

- **`serviceApiCall` takes the `api` group's `limits`.** Pass the same object the CLI gives `serviceApiPermissions`:
  its `removedFields` leave every answer before a sync reads it, so a field the group never prints (a code diff, a
  hook's secret) is not stored either. Without `limits` the answer is whole, as before.
- **`readsAsIs` and `rollBackTo` from `@wirecat/cli-core/testing`.** A CLI's store test asks `readsAsIs()` for the
  version a read-only open reads as it is, and rolls a store back with `rollBackTo(database, version)`, instead of a
  store version written in the test or its own copy of the rollback. zoom-cli's copy broke on version 83 and stopped
  the 3.8.7 release ([COORDINATION.md](../docs/dev/COORDINATION.md#store-migrations)).

### Fixed

- **The code store refuses source code.** `store.code` refuses a record holding a patch, a diff hunk or file contents
  at any depth (`validation_error`, reason `code.forbidden-field`), so an adapter that forgot
  `withoutForbiddenCodeFields` stores nothing instead of a diff. No released CLI writes code records yet.
