### Fixed

- **The LanceDB vector backend reads less and keeps one version of its folder.** With `vector_backend lancedb`, a
  search asks LanceDB to check 20 full vectors per candidate instead of 100, also when filters make it ask for more
  candidates: one widened query read up to 1.6 GB before, now at most a fifth of that. A search by meaning in either
  backend no longer asks about a kind and account that hold no vectors (45 of the 83 queries of a `search all` on the
  owner's store). On a 253,000-vector replay of a cold `search all` LanceDB reads 512 MB instead of 788 MB and sends 37
  queries instead of 83. The exact top 10 stays among the results (0.99 once filters widen the search); of the exact
  top 100 in the largest synthetic group 0.89 stays (0.998 on the owner's real vectors). Upkeep now removes every
  older version after a compaction: the versions it had just replaced stayed for an hour or more, 3.5 of a 7.2 GB
  folder. An existing folder shrinks on its next upkeep (3.2 to 0.8 GB on the replay store). A search in another
  process that opened a removed version reads the int8 index for that query. See
  [search indexes](../docs/storage/search-indexes.md).
- **A writer lock no longer fails when another process removes its folder at the same moment.** Taking a lock
  created the marker folder outside the retry that covers a folder removed by the last holder, so `mkdir` could fail
  with ENOENT (seen in the LanceDB multi-process test under load, 1 run in 8). It now retries as the rest does.
