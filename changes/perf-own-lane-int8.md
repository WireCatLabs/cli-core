### Fixed

- **`search all`'s own messages are ranked through the int8 index.** The `from:me` lane and any messages search among
  a filter's own messages ask the index to rank among those messages' chunks alone (`rowid IN`), then rescore its
  candidates by the full vectors, as every other search by meaning does. Before, a set under about 5% of the account's
  messages read every one of its full vectors (about 200 MB, 3.5 s cold for 14,000 own messages on the owner's store);
  now only the candidates' full vectors are read, beside the account's int8 rows that the messages lane has just read.
  On 100,000 synthetic messages with 4,546 own, recall@10 against the exact ranking is 1.000. The cold time on a real
  store is not measured yet. See [search indexes](../docs/storage/search-indexes.md).
