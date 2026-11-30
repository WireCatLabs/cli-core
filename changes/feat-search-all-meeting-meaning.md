### Added

- **`search all` finds meeting passages by meaning**, as it finds notes, events and messages: with the same local
  model, for each meeting account whose passages have its vectors (`meetings embed` builds them). A line found by its
  words inside a passage meaning found is one hit, found both ways. Each entry of `meetings` now says `by` and, for
  an account searched by words only, `meaningSkipped`. `--quick` and `--exact` still read no vectors.

### Fixed

- **A broad title or name piece no longer hides the chosen account's older meetings**. `search meetings` and
  `search all` read a title or participant-name piece within the account searched, before the newest 1,000 (or 50)
  matches are cut, not across every account.
