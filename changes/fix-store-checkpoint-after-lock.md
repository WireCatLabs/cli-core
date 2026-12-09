### Fixed

- **`WIRECAT_LOCK_SLOW_MS` no longer counts SQLite's automatic checkpoint as time under the write lock.** SQLite runs
  that checkpoint inside the `COMMIT` call, but only after it releases the lock, so other processes can write while it
  runs. The log line counted it in the commit part, and a slow checkpoint looked like a hold of several seconds. A
  timed write now runs the same checkpoint itself, right after the commit, and the line shows it as `checkpoint after
  the lock N ms`, outside the lock time. Untimed writes are unchanged. On SQLite before 3.51.0, which cannot read the
  log's size without copying pages, the line counts the checkpoint in the commit as before.
