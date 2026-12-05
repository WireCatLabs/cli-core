### Fixed

- **A meeting embedding run keeps its work when it runs out of time.** `meetings embed --yes` (and a CLI's own
  `meetings embeddings` built on it) embedded its whole `--limit` in one batch and saved it at the end. A local model
  holds the process while it embeds, so the 30 s deadline fired minutes late, the batch was dropped, and every rerun
  started from nothing. It now saves every 32 passages, stops on its own between batches before the deadline with
  `stopped: "deadline"` and `has_more`, and the next run continues. The command now gets a cooperative command's
  deadline (5 minutes in a terminal) instead of 30 s.
- **`images embed` stops before its deadline and keeps the pictures done.** It had the 30 s deadline of a one-shot
  command; it now has 5 minutes, stops on its own before the end, and answers `more: true`.
