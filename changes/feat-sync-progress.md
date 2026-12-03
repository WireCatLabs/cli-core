### Added

- **Every shared sync prints its progress under `--json`.** CRM, tracker, code, calendar, content, mail, document and
  meeting syncs write `{"event":"progress","step":"sync","chats":null,"chats_done":null,"fetched","total"}` to stderr, at
  most twice a second, as `messages sync` already did: counts only, never a name. `total` is set where the source says
  how much there is (documents, meetings, most mailboxes), else null. The run's log keeps the same counts as
  `sync.progress`. A CLI gets this from `run()` or `startCli`, with no code of its own; an agent's MCP call prints none.
