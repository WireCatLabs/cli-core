### Fixed

- **A host's own fake of `cloudSpeech` fits `CloudSpeech` again.** The `keyCommand` and `keyChangesModel` fields added
  with `transcriptionEngine` are optional, so asterisk-cli's tests typecheck; without them a key failure names no
  command.
