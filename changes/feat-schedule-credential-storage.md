### Fixed

- **A schedule keeps the credential storage it was made with.** `schedule command` and `schedule agent` save
  `WIRECAT_CREDENTIAL_STORAGE` (from the variable or `--credential-storage`) with the schedule, so the timer's run
  uses the same store as the command that made it. Before, the timer started without the variable unless the
  computer set it for every session, and a run on a keyring-only computer used the default store instead.

### Changed — may break callers

- **A locked or unreachable keyring is `provider_unavailable` with reason `credentials.unreachable` in every
  command.** cli-base 3.8.0 renamed the reason from `keyring.unreachable` (a `configuration_error`). `session list`,
  the sign-in that reads the old token first, OAuth sign-in, `models ai keys` and the speech setting match the new
  reason. An OAuth token saved or removed with the keyring only now fails with that reason as well, not
  `oauth.not-saved`. So a schedule's status reads `provider_unavailable (credentials.unreachable)`, the timed run
  waits for the keyring to open, and WireCat Desktop shows "unlock the keyring". Watch for: a caller that matched
  `keyring.unreachable`, such as a page that words the speech setting's refusals, must match
  `credentials.unreachable`.
