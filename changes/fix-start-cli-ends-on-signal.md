### Fixed

- **A `startCli` command ends on SIGTERM or Ctrl-C even when its work ignores the cancellation.** The signal only
  aborted the command's `AbortSignal`, so work that never read it ran on to the end, and a `wcat search all` that
  looped ran for 11 hours and survived SIGTERM. Now the process ends with 143 (SIGTERM) or 130 (SIGINT)
  `CANCEL_GRACE_MS` (5 s) after the signal if the command has not stopped, and a second signal ends it at once. A sync
  still stops at its next safe point after one signal.

### Added

- **`CliEntry.deadlineMs`** bounds a `startCli` command by its arguments: past the deadline the command is cancelled
  with a `timeout` error (`command.timed-out`) and ended after the grace period. `EntryIo.exit` ends the process, so
  tests can replace it.
