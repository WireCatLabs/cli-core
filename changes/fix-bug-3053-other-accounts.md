### Added

- `AccountRemoval` takes `otherAccounts`: further accounts a profile has in the shared store, such as the Google Meet
  calls beside a calendar. `account remove --delete-data` deletes what the store holds of them and names each under
  `removed`; `--keep-data` names them under `kept`.
