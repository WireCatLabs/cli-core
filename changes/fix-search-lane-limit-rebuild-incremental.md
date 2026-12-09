### Fixed

- **A busy computer no longer drops a lane of `search all`.** Each word lane (messages, mail, notes, events,
  memories, people) stopped after 2 s of clock time, so under load the same query found less, and the page named
  the lane only in a `# missing` line. A lane may now take 60 s, not less than the default deadlines: 30 s for a
  command, 45 s for an agent or MCP call, 60 s for `wcat search`. A search past the deadline ends with the timeout
  error and its hint. With `--timeout` above a minute, a lane slower than 60 s is still left out and named. `search messages` gets the deadline less a second, `--timeout` included, and says it stopped.
  The work budgets still stop a costly query at once. A slow search from an agent may now hold its call until the
  deadline instead of failing at 2 s.
- **`conversations rebuild` and `sync` no longer read every message on each run to find the few without a
  vector.** A run now lets SQLite pick the messages with no vector or with text edited since their vector, and
  counts the rest without reading them. Once a day a run checks every message, as each run did before. So a renamed
  chat or sender, or another time zone, is embedded again within a day, and until then the old vector still finds
  the message. While such a check finds messages with an old vector, every run checks all of them again.
