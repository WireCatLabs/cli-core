### Fixed

- **`session status --check --offline` refuses before it opens the keyring.** It read the saved sign-in first, so a
  locked keyring answered `credentials.unreachable` instead of the offline refusal (`offline.refused`).
