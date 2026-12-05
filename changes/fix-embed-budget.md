### Fixed

- **A long meeting transcript no longer fails the embedding of every meeting.** `meetingVectors.rebuild` and
  `chunksToEmbed` read transcripts within one text budget (4 MiB by default) for the whole page, so a page of ordinary
  transcripts that passed it together failed with "Transcript exceeds the vector text read budget", and so did
  `embedMeetingTranscripts` on every sync since 3.14.6. A page now ends where the next transcript would pass the budget,
  and the next page goes on. A transcript over the budget on its own (over 4 MiB or 10000 lines) is left out and
  counted: `rebuild` and `chunksToEmbed` answer `skipped`, and `embedMeetingTranscripts` answers `tooLong`, so a host
  can name it and still finish its run. Such a transcript stays unsplit, so every later run counts it again.
  `meetingVectors.ranked` (search by meaning over meetings) answers the passages whose transcripts fit the budget with
  `complete: false` instead of failing the search.
- **`WIRECAT_LOCK_SLOW_MS` names the caller in a bundled build.** The slow-lock line found its caller by skipping
  frames of `transaction.js`, but a bundle puts every module in one file, so it printed `reportHold` itself. The stack
  is now cut at `write` or `writeBatch` by reference, and the line names the caller and the three frames above it,
  joined by `<`.
