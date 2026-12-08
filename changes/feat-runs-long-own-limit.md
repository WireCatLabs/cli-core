### Added

- **A long command can set its own default limit.** `runsLong(command, { limitMs })` puts the command's own limit in
  place of the 5 minutes a long command gets by default, and its `--help` says so. For work the command knows takes
  longer, such as tg's import of a full Telegram archive (about 6 minutes for 690 MB). The owner's shared
  `long_command_timeout`, the `<APP>_TIMEOUT` variable and `--timeout` still win. `runsLong(command, "--transcribe")`
  works as before.
