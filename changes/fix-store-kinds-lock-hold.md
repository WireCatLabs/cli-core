### Fixed

- **Working out people's kinds no longer holds the store's write lock for seconds.** After an import left tens of
  thousands of people to sort, the people pass (run by `people list`, the people matcher and search upkeep) worked
  them out and kept them all in one write, which held the lock for up to 19 s while other tools waited. The work now
  runs without the lock and is kept in short writes: at most 500 people each, and fewer when they move onto sender
  bots with much mail. A pass cut by another process's write keeps what it already wrote and sorts only the rest. On a
  store that other tools write to all the time, the pass sorts 200 people per write under the lock instead, so it
  still finishes. The check of sender bots that new mail may give back to people also runs without the lock now.
