### Added

- **`meetings sync` and `meetings import` count what failed.** The answer has `failed`, the number of meetings that
  were not saved or were saved without a part that could not be read, apart from `warnings`, which also holds notes. A
  tool answers `complete: false` when it is there.
- **A source can hand over a record it could not read** (`SourceMeeting.unreadable`). The sync counts it as failed,
  saves the rest and asks for it again next time.
