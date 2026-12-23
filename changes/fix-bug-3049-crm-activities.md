### Fixed

- **CRM activities on a deal, lead, contact or company whose list failed are no longer lost.** With the `activities`
  setting on, a sync in which one list failed still read the activities, left out those on records it had not stored,
  and never read them again. The next sync with every list read now goes back to them.
- **`sync --rescan`, and a sync after a wider scope, read the CRM's activities of the last 90 days again**, so those on
  records that were not stored before are kept.
