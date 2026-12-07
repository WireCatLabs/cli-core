### Fixed

- **Dropping the chunks of gone messages no longer holds the store's write lock for seconds.** Each embed run looked
  for messages that were deleted or emptied by reading every chunk of the account inside one write: on a 5.5 GB store
  that held the lock 13 s, and another process gave up after its 5 s wait with "database is locked". The search now
  reads in pages without the lock, then drops the gone chunks 500 at a time, checking each again under the lock, so a
  message that came back in between keeps its chunk. Tracker items, business records, content posts, CRM activities,
  images and pictures drop their gone chunks the same way.
- **Syncs that remove or move many rows write in short batches.** A tracker, CRM or mail sync read every live row of
  the account inside one write to find what the service no longer lists, or which mail is the owner's. The reads now
  run without the lock and each write marks at most 500 to 2,000 rows, checked again under the lock: tracker items gone
  or out of scope, CRM deals, leads, organizations and activities gone or out of scope, CRM stage entries that expired,
  own mail, and calendar entries restored. A sync with nothing to change takes no write for them.
- **Upkeep writes stay short on a large store.** The mail index queues threads 2,000 per write, log pruning deletes
  1,000 rows per write, meeting word indexing reads its candidates and counts without the lock, and the mention drain
  finds a chat's senders by index instead of reading every message of the chat.
- **Vectors, chunks and backfills no longer wait for the disk while they hold the lock.** With `synchronous = FULL`,
  each commit synced the WAL to disk before it released the lock: on a nearly full disk that took up to 7.8 s for one
  page of message vectors, and other processes gave up waiting. These writes hold only data the next run computes
  again, so they commit with `synchronous = NORMAL`: SQLite syncs them at the next checkpoint, outside the lock. A
  crash of the program loses nothing; a power loss may lose the last of them, which the next embed run redoes. Every
  other write still syncs at commit.
