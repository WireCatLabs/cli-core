### Fixed

- **An mbox file imported from a date on is read again when more of it is asked for.** After an import with a
  `--since-time`, importing the same file whole listed nothing and answered that it was complete, so the older mail was
  never stored. The same goes for a file whose mail a rule skipped, once the rule is gone. The first import of a file
  after the update reads it once more.
