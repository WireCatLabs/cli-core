### Added

- **A tracker's own words for teams and sprints.** `addTrackerCommands({ words })` mounts the lists under the
  tracker's words, as GitHub's `repos list` and `milestones list`; the store's kinds and query fields stay the same.
- **`session start --owner <name>`** for a token that reads one user's or organization's data (`owner` in
  `tokenSessionCommand`): the account is `<id>/<owner>` from sign-in on, so documents reads work before the first sync,
  `session status` shows the owner, and `signedInOwner` reads it back (`<PREFIX>_TOKEN_OWNER` beside `<PREFIX>_TOKEN`).
- **The tracker's sync rounds in the documents' `status`**, in the progress shape every sync has (WC-LIFE-14), for a
  CLI that is a tracker too (`documentLibrary({ tracker: true })`); `trackerStatus` gives the same for any tracker.

### Fixed

- **A generated API parameter named `version` is `--version-name`**, so `--version` no longer hides it.
