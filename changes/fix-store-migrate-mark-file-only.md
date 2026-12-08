### Fixed

- **`storeMigrateCommand` refuses a `readonly` level and the MCP read tool on its own.** Only `addStoreMigrate` marked
  it `destroysLocalData`, so a CLI that mounts the exported command (beeline, zoom, drive, memo) offered
  `store migrate` as a read after 3.18.0. The command now carries the mark where it is built. The other store
  commands that replace data (`reset`, `clear`, `import`, `decrypt`, `copies delete`) reach a CLI only already marked.

### Added

- **`fileOptionOf(command)` is exported:** the option a command marked `writesFileOnlyWith` (or `newFileOutput`)
  writes its one file through, `undefined` for any other. A command with one never writes the store, so a CLI may
  open the store read-only for it. `readsOverMcp(command) && !fetchesOnly(command)` no longer says this since 3.18.0:
  it is also true of every local write (`tags add`, `meetings repair`), which then failed with "attempt to write a
  readonly database".
