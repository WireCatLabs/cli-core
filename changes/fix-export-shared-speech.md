### Added

- **`sharedTranscribeEngine(env)`** answers which engine `wcat models speech set` chose for every tool, `local` when
  unset. A host that runs its own local pipeline and calls `transcriptionEngine` only for a service (Zoom) uses it, so
  a profile with no `transcribe_engine` follows the shared setting too.
