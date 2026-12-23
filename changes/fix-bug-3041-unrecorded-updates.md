### Fixed

- **`bot watch` no longer loses an update the local store could not record.** With the store unavailable, a batch
  without messages (a reaction, a delivery status, a bot start) was printed and confirmed to the messenger, so nothing
  kept it. The batch is now confirmed only once it is recorded: polling asks for it again and a webhook answers 503.
  Each update is still printed once.
