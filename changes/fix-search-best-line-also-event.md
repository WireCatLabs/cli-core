### Fixed

- **A long note's or document's hit shows the line holding the asked words, with the lines around it.** The passage
  meaning chose was often the record's opening, which names its subject but not the row asked for. When one line
  holds more of the query's content words than that passage, the snippet is that line with its neighbours (a table
  row with its header), up to 480 characters. Short records are unchanged; nothing is reindexed. `search notes`
  shows the same snippets.

### Added

- **`search all` names a calendar event that ranked below a full first page.** When an event's title holds two of
  the query's content words and the page has no room for it, the last hit carries it in `also`, drawn as one
  `also:` line under that hit. At most one, never on a later page or under `--quick`.

### Changed — may break callers

- **`RowShape.under` takes one list or several (`UnderList | readonly UnderList[]`).** A row shape that sets one
  still works. Code that reads `shape.under.field` checks for an array first.
