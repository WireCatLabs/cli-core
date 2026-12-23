### Fixed

- **Two processes no longer both take over a lock that a crash left.** Of several started at one moment, each could
  remove the lock the first had just taken: two `serve` for one profile, two `store recover`, or two sends that both
  counted the last one allowed. One process at a time now looks at a stale lock and removes it, and the send lock is
  freed only by the one that took it.
- **A crashed `serve` whose PID went to another process no longer counts as running** (Linux). After a crash or a
  reboot `serve` refused to start, `server start` answered that it was running already, `server status` said it was
  connected and `server stop` refused. The lock now also names the process by its start time. The same holds for
  `mcp serve --http`. A lock written by an older version is judged by its PID alone, as before.
