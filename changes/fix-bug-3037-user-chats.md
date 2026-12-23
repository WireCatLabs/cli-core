### Added

- `BotMessenger.userChats`: the messenger names some people by `user:<id>` alone, so that is a chat, and `bot watch`,
  `bot messages` and the bot's local copy keep it. Before, such a message was confirmed to the messenger and left out
  of the chat history. Without the option nothing changes: `user:<id>` stays an address to send to.
- `webhookEvents` may answer a promise. It is called after the delivery before it was kept.

### Fixed

- **A webhook delivery the CLI failed to read for a reason of its own is answered 503, not 400.** Only a body that is
  not the messenger's (`invalid_response`) is answered 400.
