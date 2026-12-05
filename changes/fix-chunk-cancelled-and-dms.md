### Fixed

- **Cancelled calendar events are found by words and by meaning.** They were never cut into chunks, so a question
  about a meeting that was called off found nothing. Their text now starts with "Cancelled.", `search events` gives
  `status: "cancelled"`, and a `search all` item's text starts with "Cancelled.". An event deleted in Google before
  its time is stored as cancelled, as Google reports it, so it is found the same way. A store indexed before this
  version catches up once, on its next event index run, with no migration.
- **Direct-message chats are built into conversations without `--chat`.** `conversations links rebuild`,
  `conversations search --refresh` and every refresh built only group chats never built, so a Slack DM (and a
  Telegram, WhatsApp or Max dialog) had no chunks unless named. They are now built after the groups, still within
  `--max-chats`; channels are still built only when named. `conversations status` names them among the chats never
  built.
