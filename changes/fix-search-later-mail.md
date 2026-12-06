### Fixed

- **`later` reads mail, and finds the newest copy of the same thing.** A mail hit had no `later` records, and no
  newer mail was ever shown as one. Now a first hit gets the newest mail of its thread, or the newest document under
  its title (three words or more), however long after it came. The 30-day window still holds for records that only
  share rare words. A later mail is listed as kind `message`, as its `msg:` ref says, so the output schema is
  unchanged.
