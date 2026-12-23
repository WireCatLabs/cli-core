### Fixed

- **`store reset` no longer loses what another program writes while the backup is made.** It checked once that nothing
  had the store open and then let go. It now holds the store's write lock from before the backup until the empty store is
  in place, and checks again just before. If a program opened the store meanwhile, the reset stops and changes nothing.
- **`store restore` and `store recover` stopped halfway no longer leave no store.** Both moved the old file away before
  the new one was put in its place, so a power cut between the two steps made the next command start an empty store. The
  new file now replaces the old one in one step, as `store compact` already did, and `store restore` holds the write lock.
- `store compact` works in a folder that cannot give a file a second name: the store it replaces is copied instead.
