### Fixed

- **`account remove` removes a profile that only the store knows.** A run with the tool's folders moved but not the
  shared store's could write a profile's account and messages into the real store and leave no settings or account
  file behind; `account remove` then answered `not_found` and the data could not be removed. Now a profile the store
  maps to an account (`store.accounts.profiles()`) is removed too: `--delete-data` purges that account and forgets the
  profile, `--keep-data` only forgets which account the profile was, and both remove the profile's schedules and
  cli-core's own files of it. Nothing is signed out and no keyring entry is touched, since the profile was never
  signed in here. `--dry-run` and the answer show what the store holds of the account in a new `holds` field
  (chats, messages, emails, documents, meetings). The `not_found` message names the profiles on this computer and,
  apart, those only in the store.
- **The failing-schedule notice names the schedule's own profile.** `tg bench chats list` said
  `tg: scheduled full-sync failing … — tg bench schedule list` for a full-sync of `personal`, so the failure looked
  like `bench`'s. The hint now reads `tg personal schedule list`, and keeps the command's own profile only for a
  schedule that names none. `scheduledRuns(state, app)` answers each schedule's `profile`, and `failingNotice` takes
  the status line as a function of it (a string still works).
