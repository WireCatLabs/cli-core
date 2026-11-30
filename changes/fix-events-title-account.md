### Fixed

- **A title piece no longer hides the chosen calendar account's older events.** `search events --account` and
  `search all` read a title piece (`arbo` inside "Harbour") within the accounts searched, before the newest 50
  matches are cut, not across every account, as meetings do since 3.6.0.
