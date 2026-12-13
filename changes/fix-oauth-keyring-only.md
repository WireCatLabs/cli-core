### Fixed

- **A browser sign-in stops before the browser when `WIRECAT_CREDENTIAL_STORAGE=keyring` and the keyring is
  locked.** It went through the browser and only then failed to save, with a message that did not say to unlock the
  keyring. Now it fails up front with `keyring.unreachable`, which asks to unlock it. Nothing is written to the file
  either way.
