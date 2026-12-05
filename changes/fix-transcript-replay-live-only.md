### Fixed

- **A new transcription run is stored even when an older run gave the same result.** A transcript that matched a
  superseded one was counted as a repeat, and the newer, wrong transcript stayed live. This happened when a CLI
  changed how it names the speakers and then went back to the earlier names: `--replace` reported success, but
  nothing changed. `transcribeMeeting` now sets the new `latest` field on its append. With it, only the live
  transcript counts as a repeat, so a match with a superseded one is stored again as the live transcript. A
  provider that sends an old version again still counts as a repeat.
