### Added

- **`embedMeetingTranscripts(store, options)` embeds every account's meeting transcripts in one bounded run.** It splits
  only the transcripts that have no passages yet, in every account of the store (a Zoom import and a phone recorder's
  transcripts alike), embeds their passages eight at a time, and stops at `maxChunks`, the deadline or the signal with
  every saved batch kept. It answers `{ model, embedded, left }` as the notes and imported messages do, so a host's sync
  counts meetings in what is left. `meetingVectors.rebuild` takes `unsplitOnly` for it.
