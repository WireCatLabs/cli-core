### Fixed

- **`bot messages delete` drops from the local copy what was deleted before it stopped.** When the messenger refused a
  later message, the ones already deleted stayed in the copy, and `search messages` and `--offline` still showed them.
  A bot adapter names them in the error's `details.deleted`.
