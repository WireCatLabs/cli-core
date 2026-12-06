### Added

- **Synced pull requests, commits and releases can be listed.** `addCodeCommands` mounts `<many> list` (gthb:
  `pulls list state:open author:octocat`, `pulls list merged>=7d`), and its new `revisions` and `releases` options
  mount the host's lists of them (gthb: `commits list repo:app date>=2026-11-01`, `releases list`). The lists read
  the store, newest first and paged with `--limit`/`--page`, and narrow by query terms: `repo:`, `state:`, `author:`,
  `created:`, `updated:` and `merged:` for changes; `repo:`, `author:`, `date:` and `path:` for commits; `repo:` and
  `date:` for releases. Each row carries the `code:` ref `<many> show` opens; an author or a repository the copy does
  not hold is refused with the names it holds. The reads are `store.code.changes`, `revisions` and `releases`
  ([CODE.md](../docs/dev/CODE.md#implementation-notes-lists)).
