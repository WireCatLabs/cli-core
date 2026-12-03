### Added

- **System events: a typed record of what happened in the tools (store version 87).** A new table
  `system_events` in the shared store keeps the few things a person or an agent would act on: `sync.started`,
  `sync.finished`, `sync.failed`, `auth.expired`, `schedule.finished`, `schedule.failed`, `server.started`,
  `server.stopped`, `store.migrated`, `store.reset`, `store.restored` and `events.flooded`. An event carries codes,
  counts, durations and refs, never message text, names or addresses. The registry is
  `SYSTEM_EVENT_TYPES`; `store.systemEvents.emit` refuses any other type (`system-events.unknown-type`) and drops data
  keys its type does not allow. A repeat of a type and subject within the type's window, counted from the row's first
  time, replaces that row under a new seq with `count` + 1, so the newest row is always the newest state; a type past
  1,000 rows a day writes one `events.flooded` a day and folds the rest into its last row. The daily
  log pruning keeps `info` 14 days, `notice` and `warning` 30, `error` 90, and at most 50,000 rows, the oldest `info`
  first. Design: [events, notifications and webhooks](../docs/dev/plans/2026-12-01-events-notifications-webhooks.md).
- **Where they are written.** `messages sync` and a `serve`'s catch-up on start write `sync.*` (`what`: `messages`,
  `serve-catch-up`), a documents CLI's `sync` writes them with `what: documents`, and a sync or a `serve` whose
  sign-in the service refused also writes `auth.expired` (not for a profile never signed in). `serve` writes
  `server.started` when it listens and `server.stopped` when it ends; a scheduled run writes `schedule.finished` or
  `schedule.failed`, only into a store that already exists; an upgrade writes `store.migrated` in the migration's own
  transaction; `store reset` and `store restore` write `store.reset` and `store.restored`. A CLI writes its own with
  `emitQuietly` and `syncEvents`, which never fail the command they run in; an event is written straight into the
  file, with no migration, fill or pruning run for it, and a run that only wrote events keeps no run record for that.
- **`<tool> system-events list|types|watch`, mounted by a CLI with `systemEventsCommand(app)`.** `list` reads every
  tool's and profile's events (only one profile's when it is typed first) with `--since <seq>`, `--type sync.*`,
  `--category`, `--level` (that level and above), `--tool` and `--limit`, and answers the reader's place: `store` (the
  file's id), `head` and `floor`. A `--since` below the floor is `system-events.truncated`. `watch --jsonl` prints
  each new event as another process writes it, by polling `data_version` every 250 ms, and a
  `{"type":"reset"}` record with `reason: "replaced"` when `store reset` or `store restore` replaced the file, or
  `reason: "truncated"` when pruning took events it had not read yet. `types` prints the registry. The
  command is not `events`, which is the calendar's in wcat, gcal and the meeting CLIs.
