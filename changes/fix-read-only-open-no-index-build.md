### Fixed

- **A read-only open no longer builds indexes.** A store one version behind was migrated on a read-only open, so the
  first search after an upgrade to version 82 built its six indexes: 2.3 s on a 175 MB store, likely tens of seconds
  on a large one, and a write in a search. A version that only creates or drops indexes is now marked
  `readsWithout`: a read-only open reads a store that lacks only such versions as it is, and `store migrate`, a sync
  or `serve`'s idle slice builds them. A store behind by another version is still migrated first, as far as that
  version: a version 79 or 80 store is brought to 81, whose title tables every search reads, and not to 82.
- **`search all` skips a lane that runs out of time** and names it in `skipped`, with `code: "timeout"`, instead of
  failing the whole search. A slow disk could stop the people or messages lane at its 2 s limit and lose the other
  lanes' hits.
