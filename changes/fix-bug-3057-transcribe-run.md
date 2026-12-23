### Added

- **`transcriptionRun` holds a profile's `meetings transcribe`.** Two runs at once heard, and paid for, the same calls;
  the second is now refused with `file.locked`. It also remembers which calls failed and puts them at the end of the
  next queue, so a silent call does not use up `--max-meetings` in each run while older calls wait. `account remove`
  deletes that list.
