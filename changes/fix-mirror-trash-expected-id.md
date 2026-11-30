### Fixed

- **A file mirror trashes or replaces a remote file only while it is still the file the mirror saved.** `Expect` takes
  an optional `id`: the mirror passes the id it saved for the file (or the listed one when the remote changed since
  the last sync) to `FileTarget.trash` and `FileTarget.upload`, on a sync's deletion, replace, merge and keep-both,
  and on `files conflicts` resolution. Before, the target got only the path and hashes, so another file with the same
  content at that path could go to the trash. A target that keeps ids compares it with the file's id now and refuses
  with `conflict` when they differ; the mirror reports the file as a conflict and keeps it. A target that ignores the
  id works as before.
