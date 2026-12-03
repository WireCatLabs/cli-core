### Fixed

- **`conversations embed` no longer fails after 30 s on a fresh store.** Its default limit is now 5 minutes. Without
  `--chat` it stops before its limit, keeps what it embedded and names the chats left for the next run.
- **`runs` shows how long a failed command really took.** A command stopped by its time limit could be recorded with a
  run time of a few milliseconds, because the clock started when the failure was saved.
