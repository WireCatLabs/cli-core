### Fixed

- **`serve`'s catch-up on start finds a gap that a later message hides.** It read a chat back only when the chat list
  knew a newer message than the newest one held. After a `watch` run while `serve` was down, a failed save, or the
  recent messages Telegram sends in place of a gap it finds too long, the newest message was held and the missing ones
  before it were never read. Each chat is now read back to where a history read last held it without a gap, and a gap
  that a limit leaves is continued on the next start. The limits stay: 7 days, 500 messages a chat, 5 minutes in all.
  A start asks for more pages than before, because messages that arrived live are read once more; the first start after
  the update reads up to 7 days of each chat that no `messages sync` has read. Edits and deletions inside a gap are
  still not replayed.
