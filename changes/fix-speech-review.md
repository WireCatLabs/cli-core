### Fixed

- **`models speech` and `models ai keys` answers are described**: the entities `speech_setting` (with `changed` for
  `set` and `unset`) and `ai_key` (`stored`, `removed`) are registered, so `commands info` and the commands page list
  the fields WireCat Desktop reads.
- **`models speech show` and `set` still answer when the keyring does not**: `key.stored` is `null` and a line on
  stderr says whether a key is stored is not known. Before, they stopped with `keyring.unreachable`.
- **`models speech show` reads the address as a run does**: a broken AI model section is refused there too, instead of
  showing OpenAI's address that a run would not use.
- **A refusal before any audio names the shared setting when only the address came from it**, and the line before
  audio leaves says so when only the model came from it. A profile's refused `transcribe_url` no longer blames the
  shared setting.
- **A shared `speech` section with a model or address beside `local` is refused** (`ai.setting-invalid`): a profile
  that chose openai would have sent its audio there unseen.
- **The owner-only refusal says nothing was changed and how the owner does it**; refusals of `models speech set` name
  a command that works. A model name out of range is `ai.setting-invalid`, not `transcription.engine`.
- **`models keys` and `models ai keys` help say which key each one stores.**
