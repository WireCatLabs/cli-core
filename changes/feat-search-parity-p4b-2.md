### Added

- **A misspelt word is read as its nearest spellings in more searches.** `search notes`, `search events`,
  `notes list --search` and the Documents page, `posts search`, and the CRM files and tracker issues of `search all`
  now find «Valencia» for `Valencai`, as messages, memories and meetings already did. A word kept out with `-` or `NOT`
  is never respelled, and `--exact` never respells.
- **A piece inside a title finds tracker issues and tasks:** `miner` finds "AsicMinerValue" in the tracker issues of
  `search all`, after every issue the words found, and in `tasks list`.
- **One page says what every search supports:** the «Одинаково во всех поисках» section of the query-language
  reference lists each source against whole words, word starts, title pieces, word forms, misspellings, `-word`,
  phrases, `OR` and `word*`, with the reason for each gap still open.

### Fixed

- **`tasks list` finds a word by its other forms again when two stemmers read it apart:** `reporting` finds a task
  about "reports". English and Spanish stem the word differently, and a task had to match both.
