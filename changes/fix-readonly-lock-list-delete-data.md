### Added

- **`destroysLocalDataWith(command, flag)`** marks a command that destroys local data only in a run given that flag
  (`account remove --delete-data`), so a `readonly` level refuses only that run. Only a command never offered over
  MCP takes it, because a catalogue judges a command before any flag is given.
- **`writesFileAt(command, ...arguments)`** marks an argument that names a file the command writes
  (`store backup <file>`). The read-only lock keeps that file inside a scheduled run's work folder, as it does for
  `--output`, and the MCP catalogue lists the command as the call answers.

### Fixed

- **A `readonly` profile refuses `account remove --delete-data`.** Since 3.18 a `readonly` level lets local writes run,
  except one that destroys local data. `account remove` was not marked as one, so on a CLI whose removal stays on this
  computer (`effects: LOCAL_WRITE`: asterisk, beeline, the CRM CLIs) a `readonly` profile could delete the account's
  data from the store. `--delete-data` now counts as destroying local data; `--keep-data` runs as before.
- **Under `<PREFIX>_READ_ONLY` the MCP catalogue no longer offers `messages download` and `store backup` when every
  call refuses them.** Without a scheduled run's work folder the lock refuses any file a command writes, and these two
  write one in every run. The catalogue now asks the same outputs the call checks (`--output`, `--output-dir`, and an
  argument marked `writesFileAt`), so both say the same. With a work folder they stay available.
