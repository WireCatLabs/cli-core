### Added

- **`models ai keys set <address>` stores a key for an address alone.** The key is typed at a hidden prompt or piped
  on stdin, kept in the shared keyring entry every WireCat tool reads, and the chosen AI model stays as it is. Only the
  owner runs it; an agent is refused (`ai.owner-only`).
- **A profile's `transcribe_url` names its own transcription service.** With `transcribe_engine openai`, the audio goes
  to `transcribe_url` when the profile sets it, else to the shared AI model's address as before, else to OpenAI's. The
  key is the one kept for that address. https, or plain http only on this computer; any other address is refused
  before a recording is read (`model.address-refused`), naming `<tool> <profile> config set transcribe_url https://…`.
  `TRANSCRIBE_SETTINGS` now lists it, so a host's owner-only guard covers it too.
- **`agentOf(env)` is exported**: the agent whose terminal runs the tool (Claude Code, Codex, Gemini CLI, OpenCode,
  Cursor, OpenClaw), for a CLI's own owner-only guards.

### Fixed

- **A missing or refused transcription key names a command that changes nothing else.** It named
  `wcat models ai set openai …`, which also switched WireCat's shared AI model; it now names
  `wcat models ai keys set <address>`. An unreachable service set by `transcribe_url` points at
  `<tool> <profile> config show` instead of `wcat models ai show`.
