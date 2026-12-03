### Added

- **`transcriptionEngine` (async, loaded on first use): one engine setting for every CLI that transcribes call and meeting recordings.** A profile's
  `transcribe_engine` is `local` (the default, nothing leaves the computer) or `openai`, the user's own
  OpenAI-compatible service at the shared AI model's address, with `transcribe_model`. Every refusal comes before any
  recording is read. Its `failure(error, rerun)` turns a failed recording into a fixed message that names the engine,
  the cause (key refused, no credit left, unknown model, piece too large, service unreachable, rate limited, format
  unreadable) and the exact command that fixes it, or none when no command can, and says when the same cause would
  refuse every other recording too. `TRANSCRIBE_SETTINGS` lists the two settings for a host's owner-only guard.
- **Audio decoding errors carry reasons**: `audio.empty`, `audio.too-long`, `audio.needs-ffmpeg` and
  `audio.unreadable`, so a caller tells an unsupported format from a missing ffmpeg without reading the message. A
  model the transcription service does not know is `transcription.model-unknown`.

### Fixed

- **Cloud transcription names a key command that exists.** A missing or refused key named `<tool> models ai set`,
  which only wcat has; it now names `wcat models ai set openai …`, repeating the shared model, its address and its
  image consent as they are. When the shared model is not OpenAI's, the command chooses `gpt-5-mini`, and the message
  says that it also makes OpenAI the shared AI model.
