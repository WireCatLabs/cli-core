### Changed — may break callers

- **`system-events list` and `watch` narrow with a query and go on with `--cursor`, so a CLI can mount them.**
  `cli-dev lint` refused the flags of 3.10.4, and no CLI had mounted the command yet. Now:
  `system-events list "level:(warning OR error)" type:sync.* tool:tg --cursor 812`. The fields are `type` (a type,
  or an area and `.*`), `category`, `level` and `tool`. Terms of different fields are joined by AND, and one field
  takes several values as `field:(a OR b)`. `level:warning` is that level only, no longer "and above". `--cursor`
  replaces `--since <seq>`. `list` answers `next_cursor`, the point to go on from. `watch` without `--cursor`
  starts from now, so the `now` value is gone. In the TypeScript API, `SystemEventFilter` takes `categories`,
  `levels` and `tools` lists instead of `category`, `level` (the lowest) and `tool`.
- **A pruned cursor and a missing store name the command to run.** `system-events.truncated` gives the exact
  `system-events list --cursor` line to go on from the oldest kept event or from now.

### Added

- **`system_event` is an answer entity**, so `system-events list` lists its query fields in help and in
  `commands --json`. The shared commands' lint test now mounts `system-events`.
