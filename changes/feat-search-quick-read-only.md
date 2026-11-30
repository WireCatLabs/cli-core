### Added

- **`search all --quick` searches while you type** (library: `searchAll(…, { quick: true })`). It finds words, word
  starts and 3+ letter pieces of titles, and nothing else: no meaning, no reranker, no typo or garbled-speech
  respelling, no question discovery, no exact total. A query of one or two letters reads only the newest 2,000
  messages and the newest 2,000 mails. `--quick` with `--harder` is refused. `--exact` keeps its meaning. WireCat
  Desktop's quick search sends it through `commands --serve`.
- **`search all` finds the owner's own records too**: people by any name or username, tags and topics by name or
  alias, wcat's projects (kind `own_project`) by name, key or alias, organizations by name, memories, and content
  posts. People, tags, projects and organizations are found by a whole word, a word's start, or a 3+ letter piece
  inside a word, in that order. Memories and posts are found by their words. Each record type is a resource of its
  own for `--only` (`people`, `tags`, `projects`, `organizations`, `memories`, `posts`). `--source` names no account
  of them, so a search with `--source` leaves them out and says why.
- **Mail subjects match a 3+ letter piece inside a word**, below the hits by whole words, as note titles do. **A
  misspelt word in a mail search is corrected** to words some mail holds.
- `store migrate` answers `upkeep`: the rows each search index took in after the migration.
- `storeMigrateCommand`, `notIndexedGap`, `indexAfterSync` and `SearchIndexStore.upkeep` are exported.

### Fixed

- **A search never writes to the store**, so a store this user may not write is searched too. `search all`, `search
  messages`, notes, events, memories and meetings searches no longer build the index of rows written since the last
  build, and open the store read-only. The indexes are built by one upkeep step, run at these points:
  - by `store migrate`;
  - by `serve` in small slices;
  - by `commands --serve` when no request has come for a second;
  - at the end of a sync;
  - when a writable store closes, for up to 1 s. This is how a note just added is found at once.
- **A search over rows not indexed yet still answers.** `search all` then says how many rows it could not find by
  their words, and names `<cli> store migrate` as its next step.
- `meetings batch` no longer builds the meetings index before its searches.
- `search meetings` and the meetings search MCP tool no longer say they index new meetings first: they read the index
  as it is.
