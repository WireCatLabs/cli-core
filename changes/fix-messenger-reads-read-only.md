### Fixed

- **Every messenger command that only reads the store opens it read-only.** `tasks list|related|categories|status|review`,
  `tags list`, `conversations list|status`, `mentions list`, `stats messages waiting|responses`, `store status`,
  `searches list|history` and the other commands marked as local reads opened it writable, so on a store behind this
  build each one migrated it first: on a version 81 store that built version 82's six indexes inside a read, also as a
  `commands --serve` request. `withStore` and `withServices` now default to a read-only open for a command marked as a
  local read; an explicit `readOnly` still wins. `store migrate`, a sync or a writable close does the upkeep.
  `stats contacts|messages evidence` stays writable: its ranking builds temporary tables, which a read-only
  connection refuses.
- **`config show` reads the store's settings read-only, and `store check` no longer switches the store's journal
  mode.** Both changed the file of a store they only looked at.
