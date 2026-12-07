### Fixed

- **A permission refusal keeps the error shape callers compare.** The read-only lock refuses with the reason
  `access.denied` again, as before 3.17.0, and a refused permission level no longer adds `setting` to the error's
  details; the `permission.allow` next step still names it. tg, max, gcal and wcat tests that compare these failed
  against the first 3.17.0 build.
