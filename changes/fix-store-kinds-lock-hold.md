### Fixed

- **Working out people's kinds no longer holds the store's write lock for seconds.** After an import left tens of
  thousands of people to sort, the people pass (run by `people list`, the people matcher and search upkeep) worked
  them out and kept them all in one write, which held the lock for up to 19 s while other tools waited. The work now
  runs without the lock and is kept 500 people per write. A pass cut by another process's write keeps what it already
  wrote, and the next pass sorts only the rest. The check of sender bots that new mail may give back to people also
  runs without the lock now.
