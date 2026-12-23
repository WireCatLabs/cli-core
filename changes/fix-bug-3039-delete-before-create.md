### Fixed

- **A deletion that arrives before its message is no longer lost.** The store kept nothing for a message it did not
  hold, so the late copy was saved with the deleted text in full. It now remembers the deletion when the messenger names
  the chat, also for a chat not stored yet; only a read made after the deletion brings the message back. A deletion
  without a chat (Telegram's private chats and basic groups) is still dropped when the message is not held, because
  nothing says which chat it belongs to.
- `serveEventCases` in `./testing` has a case for it, so a CLI that runs them checks it when it takes this version.
