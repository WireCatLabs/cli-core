### Fixed

- **Saving an embedding batch no longer holds the store's write lock for seconds.** `saveMessageVectors` and
  `saveVectors` now write 16 vectors per transaction and pause between them, so another process waiting for the store
  gets in. One batch of 128 message vectors held the lock up to 3.3 s on a large store, while a timed `wcat` run
  embedded messages. Each message's vector and chunk still commit together, so a run cut between two writes leaves the
  rest for the next run. Both methods now throw when called inside another write.
