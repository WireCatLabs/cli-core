### Changed — may break callers

- **`system-events list` and `watch` narrow with a query and go on with `--cursor`, so a CLI can mount them.**
  `cli-dev lint` refused the flags of 3.10.4, and no CLI had mounted the command yet. Now:
  `system-events list "level:(warning OR error)" type:sync.* tool:tg --cursor 812`. The fields are `type` (a type,
  or an area and `.*`), `category`, `level` and `tool`. Terms of different fields are joined by AND, and one field
  takes several values as `field:(a OR b)`. `level:warning` is that level only, no longer "and above". A type the
  registry does not have is refused and names `system-events types`. `--cursor` replaces `--since <seq>`.
- **`system-events list` answers the shared list envelope.** The events are `items`, and `page.next_cursor` is where
  the next page starts; on the last page a reader goes on from the last event's `seq`. Without `--cursor` the list is
  the newest events. `store`, `head`, `floor` and `profiles` are no longer in the answer, and `--json=type,level`
  now narrows each event. `watch` without `--cursor` starts from now, so the `now` value is gone. In the TypeScript
  API, `SystemEventFilter` takes `categories`, `levels` and `tools` lists instead of `category`, `level` (the
  lowest) and `tool`.
- **A lost place and a missing store name the command to run.** A cursor whose events were pruned
  (`system-events.truncated`) or that is past the newest event because the store was reset or restored (the new
  `system-events.ahead`) answers the exact `system-events list … --cursor` line, with the query as typed.

### Added

- **`system_event` is an answer entity**, so `system-events list` lists its query fields in help and in
  `commands --json`. The shared commands' lint test now mounts `system-events`.
