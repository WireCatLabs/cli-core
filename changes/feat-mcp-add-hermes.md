### Added

- **`mcp add hermes` adds a profile's local MCP server to Hermes Agent**, as `mcp add codex` and
  `mcp add claude-code` do for theirs: `tg personal mcp add hermes`. It runs `hermes mcp add` with every tool turned
  on, then reads Hermes's config back, so a server Hermes could not start is reported as an error instead of saved.
  It needs `hermes` on the `PATH`; a profile that offers writing tools still needs `--allow-writes`. cli-core now
  needs `@wirecat/cli-base` 3.3.0 or later (peer range `^3.3.0`), the first with Hermes in its MCP setup.
