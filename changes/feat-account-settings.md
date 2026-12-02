### Added

- **`accounts.setPath(key, path)`** keeps the folder on this computer an account was read from in its settings
  (`settings.path`), and `null` forgets it; the account's other settings stay. `files import --subject` writes it, and
  `knowledge.ownerProfile()` shows it with the owner's and his companies' folders
  ([cli-private#565](https://github.com/WireCatLabs/cli-private/issues/565)).
