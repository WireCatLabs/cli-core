### Fixed

- **`recordings list` pages with `--page`.** It took only `--limit`, while its own next step said `--page`, which it
  refused. It now takes `--limit` (50 by default) and `--page`, answers `page.has_more` and `page.next_page`, and the
  next step keeps the query.
- **`recordings confirm <id> --file -` reads the owner's edited text from stdin.** A text that differs from the
  proposal is sent and marked `edited: true` on the delivery, and `retry` sends the edited text again. An empty text is
  refused (`recordings.text-empty`) and nothing is sent.
- **The recordings owner commands take `--from-app`,** as every other owner command does: `start`, `stop`, `retry`,
  `confirm`, `reject` and `rules create|update|delete|import|test|run`. MCP tools never offer it, and it does not get
  past the read-only lock.
- **`models ai keys remove` (and `models ai remove`) works when the OS keyring does not answer.** It removes the key
  from the file store, says where it removed it from (`removed_from`), and says the keyring could not be checked
  (`keyring_answered: false`). With nothing to remove it says so instead of failing.
- **`recordings rules export --output` is refused in a read-only run** (cli-core #3670). Printing the rule still works.
  Only a run under `<PREFIX>_READ_ONLY` sees the change, and such a run was never meant to write the owner's files.
