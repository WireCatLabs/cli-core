### Added

- **`store compact` gives the store's free pages back and puts its pages in order, and `serve` does it weekly at
  night.** On the owner's 10.9 GB store a compact by hand took it to 8.9 GB and a cold `search all` from 15–17 s to
  6–7 s. The command copies the store with `VACUUM INTO` under the write lock, checks the copy and swaps it in without
  the path ever standing empty; a writer in another process gets `store.busy` meanwhile and its retry lands in the new
  file. It refuses while another process has the store open (`store.in-use`) or when the copy would not fit
  (`store.low-disk`); `--dry-run` says the free pages, the share added since the last compact, the expected size and
  the disk it needs, and `--keep-copy` keeps the old file as `<store>.pre-compact`. A running `serve` compacts the store
  itself between 2:00 and 5:00 local time, at most once a week, when 20% of its pages are free or a quarter were added
  since the last compact, and listens again after; the shared setting `store_compact` (`weekly` or `off`, the owner's)
  turns it off. `store info` shows the last compact as `compact`
  ([ARCHITECTURE, "Compaction"](../docs/dev/ARCHITECTURE.md#compaction)).
