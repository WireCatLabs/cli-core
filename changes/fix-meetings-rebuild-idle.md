### Fixed

- **A sync with no new meetings no longer holds the store's write lock in "meetings by meaning".**
  `meetingVectors.rebuild` ended with a sweep for passages whose meeting is gone, run inside a write for every
  account, on every sync. SQLite led it by the account, so for a mail or messenger account it read every chunk of
  that account under the lock, though the account had no meetings. On a large store that held the lock 3 to 8 s on
  each timer run. Now the sweep looks only at meeting passages, outside the lock, and writes only when it found some.
- **Backfills that cut text into passages hold the lock a bounded time.** Cutting the attachments saved before they
  had passages ran every such email in one write, on each mail embedding page. The word and passage index of notes,
  documents, events and mail, and the passage backfills of posts, tracker items and CRM activities, wrote up to 200
  rows per write whatever their length. Each write now ends at about 1 MB of text (the word index may pass it by
  the one row it was indexing), a single longer row still goes alone, the backfills read a long row's text only in
  the write that cuts it, and the loop pauses between writes so another process gets the lock.
