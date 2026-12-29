### Fixed

- Saving a row again no longer fails with `UNIQUE constraint failed: involvement_pending…` when that row is still
  queued for processing: a tracker sync could not save comments. Store version 96 recreates the queue triggers;
  older builds keep reading and writing the store, and get the fix too.
