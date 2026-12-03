### Added

- **`models ai keys set <address>` stores a key for an address alone**, and `models ai keys remove <address>` removes
  it. The key is typed at a hidden prompt or piped on stdin and kept in the shared keyring entry every WireCat tool
  reads; the chosen AI model stays as it is. Only the owner runs them; an agent is refused (`ai.owner-only`).
- **A profile's `transcribe_url` names its own transcription service.** With `transcribe_engine openai`, the audio goes
  to `transcribe_url` when the profile sets it, else to the shared AI model's address as before, else to OpenAI's. The
  key is the one kept for that address. An address that is not https (or http on this computer), or that carries a user
  name, key or query, is refused before a recording is read (`model.address-refused`), and the refusal shows only its
  scheme and host. A host offers it by declaring `transcribe_url` in its profile schema, checked with the new
  `transcribeUrlAllowed`. `TRANSCRIBE_SETTINGS` lists it, so an owner-only guard built from that list covers it.
- **`agentOf(env)` and its `RunAgent` are exported**: the agent whose terminal runs the tool (Claude Code, Codex and
  others), for a CLI's own owner-only guards.

### Fixed

- **`config set` no longer shows a refused address back**, since it may carry a key or a password.
- **A missing or refused transcription key names a command that changes nothing else.** It named
  `wcat models ai set openai …`, which also switched WireCat's shared AI model; it now names
  `wcat models ai keys set <address>`. A test that pins the old message or `fix` text needs the new one.
  `CloudSpeech.keyChangesModel` is no longer set.
