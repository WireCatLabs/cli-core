### Added

- **`status` shows the code part of a sync, while it runs and after it.** A CLI that also copies a code host (gthb)
  passes `documentLibrary`'s `code` option with its own words, and `status` answers each repository under `code`: the
  changes held against the host's count (`saveCodeTotals`), the commits held, the reads queued and whether the history
  reached its floor, in the WC-LIFE-14 progress shape with a `line`. Before, `status` beside a long first code sync
  showed only the issues and `progress: {done: 0, total: null}`.
- **A sync can say what it reads and why it is long.** `syncReading(line)` puts the CLI's own words in place of the
  bare count in the text line a long sync prints every ten seconds (gthb: pull requests and commits done of their
  totals, the time left); `syncNote(line)` says one line at once, in text only. `codeHistoryFrom` tells a CLI the
  oldest commit time the next code sync walks to, so its count of commits ahead uses the engine's own window.

### Fixed

- **A code sync no longer borrows the documents' total in the progress line.** gthb printed
  `sync: 27 of 1 saved so far` because the one README was the only total declared; the code part now declares its
  total unknown, so the line says `27 saved so far` and Desktop's bar is indeterminate.
