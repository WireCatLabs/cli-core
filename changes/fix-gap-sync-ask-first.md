### Fixed

- **A next step that fills a gap in the store now waits for the owner.** Mail search's `sync --query`, a messenger
  answer's `messages sync` for history or chats the store does not hold, and `meetings sync` after a read from the
  service were marked `safe_to_auto_execute: true`, so an agent could pull months of mail or messages into the store
  unasked. They are now `false`, as the wcat skill already says: ask the owner, then sync and search again. cli-core
  tells the two cases apart by the step id, so the mail and meetings steps have new ids, `mail.sync-found` and
  `meetings.sync-found`; a CLI's own `mail.sync` or `meetings.sync` resume stays safe. A step that goes on with a sync
  the owner already runs stays safe too: a resume after a partial run, and the new id `messages.sync-again`, which
  `messages sync` now uses for messages it left without vectors, and `store check` when the store is behind the chats
  the owner syncs (WC-CMD-17, [#3777](https://github.com/WireCatLabs/cli-core/issues/3777)).
