### Fixed

- **A saved level for a command whose name holds a digit is taken.** `permissions.api.projects-v2.list` or
  `permissions.api.reports.1-day` was refused as naming no command, so the CLI stopped with a configuration error and
  `mcp serve` exited before an agent could connect. A command path key may now hold digits, and a word past the first
  may start with one, as commands generated from GitHub's REST API do.
