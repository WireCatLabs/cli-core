### Fixed

- **`search meetings` and `search all` name `store migrate` for meetings saved since the search index was last
  built.** Since 3.6.0 a search never writes, so `search meetings`' old step, "the next search indexes them first", was
  no longer true, and `search all` said a meeting account was behind with no step at all. Both now give the
  `store.migrate` step, and each `missing` entry names it. `MEETING_STEPS` holds that step in place of
  `meetings.search-again`.
