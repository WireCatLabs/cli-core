### Added

- **`WIRECAT_LOCK_SLOW_MS` names the writes that hold the store's lock too long.** Set to a number of
  milliseconds, it prints to stderr each write transaction that held the write lock, or waited for it, at least that long: the time
  spent in its body, its drains, its checks and its `COMMIT`, how long it waited for the lock, the gap since this
  connection's last commit, the rows it drained and its caller. A write that gave up waiting for the lock prints
  `lock wait … failed` with its caller. Another process waits only 5 s for the lock, so this is how to find the
  write that made it fail with "database is locked". The `COMMIT` part also counts an automatic WAL checkpoint,
  which SQLite runs after it has released the lock ([architecture](../docs/dev/ARCHITECTURE.md)).
