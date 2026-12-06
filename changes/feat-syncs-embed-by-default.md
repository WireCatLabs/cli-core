### Fixed

- **Every sync makes what it saved findable by meaning, with no extra step.** A messenger's `messages sync` now
  builds the changed chats' conversations and embeds their chunks and each message on its own after the fetch, as
  `conversations rebuild` does, until the sync's deadline; its answer's `meaning` says what it built and embedded and
  counts the messages and chats left (`--no-catch-up` skips it). The calendar, tracker, CRM and documents syncs embed
  by default too, bounded by the deadline instead of 600 passages a run; `--embed` is still accepted and changes
  nothing. A missing model never fails a sync and leaves it complete, since another run would not get the model: the
  answer names the download in `missing` and `next`, or in `meaning.skipped`. A passage that already has a vector of
  the model, from this CLI or from `wcat sync`, is skipped. A documents sync with enrichment turned on now enriches on
  every sync, as it embeds, not only with `--embed`.
- **A rebuild or sync that leaves embedding work answers `complete: false`.** `conversations rebuild` answered
  `meta.complete: true` and `left: []` while `messages.left` was 944, so a caller that runs it until complete stopped
  early (seen with slk on a benchmark store: the 5-minute default deadline ran out at 235 s). Now any messages or
  chats left without a vector make the answer incomplete, `missing` names them and `next` is the same command. The
  messenger, calendar, tracker, CRM and documents syncs do the same when their deadline leaves passages unembedded.
  `messages sync` and `conversations rebuild` are resumable syncs now: such an answer exits 0, and in a terminal they
  get a sync's 15 minutes instead of 5.
- **An mbox import reads the whole file in one run.** It goes on 200 messages a round, each round saved, until the
  file is read or the run's budget stops it, instead of stopping after 200.
- **Embedding steps count what is left.** The notes, calendar, tracker, CRM and content embedders answer `remaining`
  on every run, not only when the deadline stopped them; 0 means every passage is found by meaning.

### Added

- `embedStoredMessages` embeds the messages of every account in the store, a messenger's synced ones too, so
  `wcat sync` can finish them without the messenger's own step. `embedCrmActivities` is exported for the same reason.
