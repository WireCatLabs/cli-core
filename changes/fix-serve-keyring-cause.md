### Added

- **`keyringWait`, `isLockedKeyring`, `keyringBackoff` and `keyringOutOfReach` are exported** (experimental), so a CLI
  with a serve of its own (max-cli's) waits for a locked keyring the same way as the shared one.
- **`keepsFailure` on `BaseContext.run` and `ConnectOptions`.** False leaves a failed run unkept, for a retry whose
  failure was already recorded once.

### Fixed

- **`serve` ends at once, saying why, when it starts with no session bus.** Run from cron or ssh with no
  `DBUS_SESSION_BUS_ADDRESS` and no `$XDG_RUNTIME_DIR/bus`, or with the bus `disabled:`, serve waited forever for a
  keyring nobody could unlock and told the owner to log in to the desktop. Now it ends with `serve.no-session-bus`
  and names the variable that is missing ([STANDARD.md](../docs/dev/STANDARD.md)). At a terminal, `keyring_waiting`
  also quotes the error it waits on.
- **A serve waiting for the keyring keeps one failed run, not one per look.** Each look wrote a failed-run record, up
  to 288 a day at the 5-minute cap; the next ones in the same wait are no longer kept (with `--record`, every run
  still is).
