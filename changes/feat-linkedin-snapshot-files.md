### Added

- **`linkedinSnapshotFiles` turns LinkedIn's member snapshot into the archive's files.** The DMA API's
  `memberSnapshotData` returns a domain's rows a page at a time, keyed by the "Download your data" column names. The
  function merges each domain's pages into one CSV (`CONNECTIONS` → `Connections.csv`, `INBOX` → `messages.csv`,
  `PROFILE` → `Profile.csv`, `INVITATIONS` → `Invitations.csv`, any other → `<DOMAIN>.csv`), so a CLI passes the API's
  answer to `ingestLinkedin` unchanged. The text has no spreadsheet guard: a leading `=` stays, so message ids match
  the ones the archive gives.

### Changed — may break callers

- **`tokenSessionCommand`'s `verify` is told who asks.** A fifth argument, `"start"` or `"check"`, says whether
  `session start` or `session status --check` runs it, so a CLI no longer reads `command.name()` to tell them apart.
  It is optional, so a `verify` with four parameters keeps working; only a `verify` that already takes a fifth
  parameter of another type no longer fits `TokenSessionOptions`.
