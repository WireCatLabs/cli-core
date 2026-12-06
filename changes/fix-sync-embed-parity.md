### Fixed

- **An mbox import with `--max-messages` stops at that many again.** Since the import went on round after round to
  the end of the file, it read past the owner's limit. Only an import without one goes on to the end now.

### Added

- **`embedSyncedDocuments` in `@wirecat/cli-core/documents`, for a CLI whose `sync` is its own.** It embeds what the
  sync saved until the run's deadline, and in place of a missing model it gives the download step, so the sync still
  answers what it saved. drive and notion use it instead of calling `embedNotes` with a 600-passage cap.
