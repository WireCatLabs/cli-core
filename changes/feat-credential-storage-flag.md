### Added

- **`--credential-storage` is an option of every command of every CLI**, `setup` and `session start` included.
  `file` keeps sign-ins in the private file only, so a computer with no keyring can choose it outright. `keyring`
  keeps them in the keyring only: nothing touches the file, and a locked keyring is an error that asks to unlock it.
  Left out, the keyring is tried first with the file behind it, as before. It is a root option: a command that
  already had its own `--credential-storage` still gets the value. It reaches every `Credentials` of the run, a CLI's
  own stores included, as cli-base's `WIRECAT_CREDENTIAL_STORAGE` (cli-base 3.7.1); that variable says the same for
  every tool on the computer, and the option wins over it.
