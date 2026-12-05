### Added

- **`importedReadCommands` (experimental) mounts the message reads for a provider that only an import fills.** It
  gives a CLI such as `lnkd` `chats list|show`, `messages list|show|context` and `search messages` over the local
  store, with cli-core's own query words and output. It mounts no write and no live command, and nothing connects: a
  read answers from what the CLI's sync wrote. It takes only a provider marked `imported` in the registry (`linkedin`,
  `phone`, `import`). Its reads and their help name `sync`, never `serve`, since such a CLI has no `serve`.
