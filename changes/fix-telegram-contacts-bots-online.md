### Added

- **`contacts list kind:`** (#3907): what a contact is, `person`, `bot`, `service` or `organization`, one kind each;
  `-kind:person` lists all but people. `bot` and `service` are the words `kind:` reads of a chat: a bot is an identity
  marked a bot or a dialog the messenger marks one (`isBot`), a service a dialog marked `peerKind: "service"`.
  `organization` is the person kind the people list works out. `ContactFilter` takes `kind` and `notKinds`, and the
  store reads the owner's aliases in one query (`contactAliases`).

### Fixed

- **`search all`'s person lane no longer takes a bot, a service account or an organization for the person a question
  names** (#3907). Since 3.20.5 a Telegram private chat with no recorded members counts for its partner, bots and
  service chats too, so "father" could find BotFather. They stay contacts; the lane reads `kind:person` only.
- **`contacts list` while connected lists the messenger's whole list again** (#3907). It read the store as soon as
  the store kept one contact, so after reading one private chat on a fresh install the list showed that person only.
  Online it now always lists the messenger's dialogs, with the stored aliases. The store still answers `name:`,
  `notes:`, `email:`, `phone:` and `kind:` queries, and the whole list offline.
