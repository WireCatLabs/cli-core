### Fixed

- **`tasks show`, `tasks agenda`, `stats tasks show`, `templates list|show|preview` and `models consents show` open
  the store read-only.** They opened it writable, so on a store behind this build each one migrated it first: on a
  version 81 store that built version 82's six indexes inside a read, and a `commands --serve` request waited for it.
  They now read an older store as it is, as `search all` does since #3519.
