### Added

- `AccountRemoval` takes `sharedData`: databases beside the store that several accounts of a tool share. `account remove
  --delete-data` deletes the account's rows there and names them under `removed`; `--keep-data` names them under `kept`.
