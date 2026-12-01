### Changed — experimental

- **A first code sync reads 30 days back, and later syncs extend it to 90.** Without `--since-time`, the first sync of
  a repository walks commits from the last 30 days, so it finishes sooner. Each later sync whose history is complete
  reads 30 days further back, until it holds 90 days. `--since-time` still sets the floor itself
  ([CODE.md](../docs/dev/CODE.md#implementation-notes-sync-engine)).

### Fixed

- **A force-push made while a lower floor was being read is still found.** Once that deeper history was complete, the
  sync checked only the heads that moved after it; it now checks every head moved since the last check. A revision
  stored with that deeper history also gets a generation above a parent whose own was raised, so the force-push check
  does not stop early on it.
