### Fixed

- **Fewer "database is locked" waits on a slow disk.** Every store write now commits with SQLite
  `synchronous = NORMAL`. Before, most writes committed with FULL, which syncs the write-ahead log to disk while the
  write lock is held. On a slow disk that held the lock for seconds, and other tools sharing the store waited or
  failed with "database is locked". Now the log is synced at the next checkpoint, outside the lock. The trade-off:
  after a power cut the last few seconds of writes may be lost, and the store file stays intact. `PRAGMAS` now
  includes `PRAGMA synchronous = NORMAL`.
