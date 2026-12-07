### Fixed

- **Dropping the chunks of gone messages no longer holds the store's write lock for seconds.** Each embed run looked
  for messages that were deleted or emptied by reading every chunk of the account inside one write: on a 5.5 GB store
  that held the lock 13 s, and another process gave up after its 5 s wait with "database is locked". The search now
  reads in pages without the lock, then drops the gone chunks 500 at a time, checking each again under the lock, so a
  message that came back in between keeps its chunk. Tracker items, business records, content posts and CRM activities
  drop their gone chunks the same way, and the mail index queues and cuts threads in short writes with a pause between
  them.
