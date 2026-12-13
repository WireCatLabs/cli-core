### Added

- **`--credential-storage file` is an option of every command of every CLI**, `setup` and `session start` included,
  so a computer with no keyring can choose the private file outright. It is a root option: a command that already
  had its own `--credential-storage` still gets the value. It reaches every `Credentials` of the run, a CLI's own
  stores included, as cli-base's `WIRECAT_CREDENTIAL_STORAGE`; that variable says the same for every tool on the
  computer, and the option wins over it.
