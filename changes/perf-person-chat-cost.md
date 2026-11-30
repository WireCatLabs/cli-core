### Fixed

- **`search all` costs less when the question names a person.** The search inside that person's chat no longer looks
  for follow-ups, which it never showed: about 60 to 80 fewer SQL statements per named person (198 → 127 on one
  question, 322 → 240 with two people). The hits and their order are the same.
- **A compact `later:` line keeps 200 characters, not 120.** At 120 an agent read "We'll do it on Sunday, May 25, at 3"
  and lost the "pm". `RowShape.under` cuts to 200 unless it sets `chars`; `--full` still keeps the whole text.

### Added

- **`SearchQuery.followUps: false`** leaves discovery's follow-ups out, for a caller that keeps only the hits' order.
