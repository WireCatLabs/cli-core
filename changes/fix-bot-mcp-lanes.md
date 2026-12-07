### Added

- **`createBotServer` takes `lane`**, the lane each call runs in: pass `laneAt(root)` for the bot server to run reads
  beside a send or a sync, as `bot mcp serve` does. Without it the server keeps one call at a time.

### Fixed

- **The bot MCP server (`bot mcp serve`) runs calls side by side too.** A read, such as `me` or `messages list`, now
  answers at once while a slow send or a `bot messages sync` is still running. Sends and other writes still go one at
  a time, so two sends to one chat keep their order and a send cancelled while it waits never goes out; syncs go one
  at a time too.
  ([ARCHITECTURE.md](../docs/dev/ARCHITECTURE.md), follows
  [cli-core#3806](https://github.com/WireCatLabs/cli-core/pull/3806))
