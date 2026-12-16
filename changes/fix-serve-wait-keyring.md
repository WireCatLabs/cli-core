### Added

- **`Running.waiting` and `BaseEnvironment.keyringBackoff`.** A `server status` probe answers `waiting: { reason, since }`
  for a serve that is up but waits for a locked keyring; `keyringBackoff` is a test's hook into how long serve waits
  between looks.

### Fixed

- **`serve` waits for a locked keyring instead of exiting.** A keyring locked at boot or after a screen lock ended
  serve with `credentials.unreachable`; its unit restarted it every 30 s, hit the start limit after 10 minutes, and
  serve stayed down until someone started it by hand (36 hours on 2026-12-14). Now serve stays up, logs
  `keyring_waiting` once, looks again after 30 s, doubling to 5 min, and connects by itself once the keyring opens,
  logging `keyring_unlocked`. A stop or a newer install ends the wait at once. Any other failure (a revoked login,
  a bad session) still ends serve as before. `server status` shows the state as `waiting: { reason, since }`
  ([STANDARD.md](../docs/dev/STANDARD.md)).
