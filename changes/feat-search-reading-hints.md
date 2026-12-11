### Added

- **A message a bot sent is marked.** `search all` hits and message items carry `sender_is_bot: true` when the store
  flags the sender as a bot, or the sender's name ends in the word "bot" ("бот"), or its username ends in "bot" as
  every Telegram bot's must. An exported history keeps no bot flag, so the name is what tells. An agent read a bot's
  digest that named a person as that person's own message. `senderIsBot` is exported.
- **`search all` says how it read a period in the question's words.** `period` gives the words ("май 2023") and the
  first and last day they were read as. Such a period only moves hits inside it up, so an answer can offer the
  `date:` window that keeps to it. A query with its own `date:` gets none. `Period` carries `named`.

### Fixed

- **A chat an import filled is no longer counted as never fetched.** A store built from an exported history said
  "searched 954,242 messages in 376 chats — 376 never fetched" on every empty search. A chat whose oldest message held
  came from an import (`via: "import"`) now holds its history up to the export. `ChatCompleteness` carries `imported`.
