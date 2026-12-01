### Added

- **`serviceApiCall` takes the `api` group's `limits`.** Pass the same object the CLI gives `serviceApiPermissions`:
  its `removedFields` leave every answer before a sync reads it, so a field the group never prints (a code diff, a
  hook's secret) is not stored either. Without `limits` the answer is whole, as before.

### Fixed

- **The code store refuses source code.** `store.code` refuses a record holding a patch, a diff hunk or file contents
  at any depth (`validation_error`, reason `code.forbidden-field`), so an adapter that forgot
  `withoutForbiddenCodeFields` stores nothing instead of a diff. No released CLI writes code records yet.
