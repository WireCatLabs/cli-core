### Fixed

- **Splitting meetings for search by meaning no longer holds the store's write lock for seconds.**
  `meetingVectors.rebuild` wrote a whole page of transcripts (up to 100 in a sync, 1000 in `meetings embeddings`) in
  one transaction. On a real store it held the lock for 5 to 7 s, longer than the 5 s another process waits, so a
  `gthb sync` or another step writing at the same time failed with "database is locked". Now the page is read and
  split outside the lock, and each transcript's passages are written in their own short transaction with a pause
  after it. A reader still sees all of a transcript's passages or none. A run stopped halfway keeps the transcripts
  it finished.
