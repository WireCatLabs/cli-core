### Added

- The handler `watch` and `listen` give a messenger now resolves `true` once the event is in the store and `false` when
  it could not be written, as `feed`'s handler already does. A messenger that delivers an event once can keep it until
  it is saved.

### Fixed

- **`serve` and `watch` save what arrives while they stop.** For a messenger that keeps its history in the store, the
  connection stayed open for a moment after `watch` ended, and what came then was dropped. It is now saved the way a
  one-shot command saves it.
