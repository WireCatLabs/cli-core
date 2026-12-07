### Added

- **Writes for a code host CLI.** `addCodeCommands({ writes })` mounts `<many> comments create`,
  `<many> comments reply` (in a review comment's thread) and `<many> update` (`--status open|closed`, `--add-label`,
  `--remove-label`, `--add-assignee`, `--remove-assignee`) for each write the CLI's `CodeWriter` takes. Each is `deny`
  until the owner turns its own key on (`pulls.comments.create`, `pulls.comments.reply`, `pulls.update`), asks at
  `ask`, takes `--dry-run`, finds its target in the copy only, refuses before any request what the host cannot do, and
  is sent once. There is no merge and no write to code. ([CODE.md](../docs/dev/CODE.md#writes))
