### Added

- **One transcription setting for every WireCat tool: `models speech show | set | unset`** (wcat). `set local` keeps
  recordings on this computer; `set openai [--model <model>] [--base-url <url>]` sends them to OpenAI or a service that
  works like it. It is kept in the `speech` section of the shared config, beside the AI model. `transcriptionEngine`
  uses it for each of `transcribe_engine`, `transcribe_model` and `transcribe_url` a profile leaves unset; a profile's
  own value still wins. The key is stored apart with `models ai keys set <address>`. Only the owner runs `set` and
  `unset` (`ai.owner-only`); Desktop passes `--from-app`. A broken section is refused with
  `ai.setting-invalid`, naming `wcat models speech unset`.
- **A transcription failure names the level of the value at fault**, shared or the profile's, and its fix works at
  that level: `wcat models speech set local` when the shared setting chose the service. `TranscriptionEngine.chosenIn`
  is `profile`, `shared` or `default`.
- **`models local-only show` lists transcription**, with the address the shared setting sends recordings to.

A call or meeting CLI follows the shared setting once it is on this version. Until the owner sets it, that is the
local model, as before.
