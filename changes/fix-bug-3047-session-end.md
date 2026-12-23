### Fixed

- **`session end` fails with `credentials.unreachable` when the keyring is locked and may still hold the token.** It
  printed `ended: []` and exited 0, which reads as "there was no sign-in", and the token was there again after the
  unlock. `models keys remove` does the same for a stored API key. `[]` now means that nothing was stored. On a computer
  without a keyring, a token kept in the file is removed as before, and `session end` with nothing in the file fails
  the way `session status` does.
