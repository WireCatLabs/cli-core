### Fixed

- **`meetings review` shows the text a rule step wrote.** Its summary had only `overview` and `next_steps`, so a
  recordings rule's `output: "text"` step (a CRM note, say) looked like an empty summary. The summary now carries
  `content`, as `meetings show` does since 3.15.7.
- **The recordings docs say what happens to a call that cannot be transcribed.** After `wait_hours` the recording ends
  `skipped` with the source's reason, and later runs leave it alone
  ([recordings](../docs/recordings.md#running-rules)).
