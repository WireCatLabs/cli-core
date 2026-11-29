### Added

- **A 3+ letter piece inside any title or name matches** (owner's ruling NEED-167 A, 2026-11-29; store version 81).
  `miner` finds "AsicMinerValue" in `search notes`, `search events`, the meetings, deals and business lanes of
  `search all`, and `documents list`, which backs Desktop's Documents page and found it by whole words only. The
  piece ranks below every hit the words find (whole word, word start, other forms), in any letter case, Cyrillic
  too, with ё and е either way, and with `--exact` too, which keeps it a cheap lookup. Store version 81
  adds one trigram index per title or name column: documents (title and file name), notes, mail subjects, events,
  meetings, attachment names, files, tasks, tracker items and people; triggers keep them current, and the
  migration builds them from the rows already stored. It is additive: older builds keep using the store.
  `store.titles.holding(kind, words)` reads them.

### Fixed

- **`search notes` no longer puts a title holding a letter or two first.** `a` and `an` found "Plan" and ranked it
  above every hit the words found. A title holding every word whole still comes first, as before.
