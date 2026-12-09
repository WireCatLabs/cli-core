### Fixed

- **Bots and service accounts are no longer Telegram contacts** (#3907). Since 3.20.5 a private chat that records no
  members counts for the person whose id names it, and Telegram keeps bots, its service notifications (777000) and
  Replies in private chats too. So BotFather could be a contact, and `search all`'s person lane could match it on a
  word such as "father". Such a chat is now left out when the messenger marks it a bot (`isBot`) or a service chat
  (`peerKind: "service"`), or when its person is a known bot.
- **`contacts list` while connected lists the messenger's whole list again** (#3907). It read the store as soon as
  the store kept one contact, so after reading one private chat on a fresh install the list showed that person only.
  Online it now always lists the messenger's dialogs, with the stored aliases. The store still answers `name:`,
  `notes:`, `email:` and `phone:` queries, and the whole list offline.
