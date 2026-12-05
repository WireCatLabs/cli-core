### Added

- **People are found by meaning.** `embedBusinessRecords` now also cuts one chunk per person (name, other names, where
  they work, emails, phones, tags and notes about them) and embeds it, and the `people` lane of `search all` joins the
  people nearest in meaning to those found by name, reporting how it searched in `personLane`. A removed person's
  chunk and unused vector are dropped on the next run.
