### Fixed

- **An MCP server runs calls side by side; a sync no longer blocks a search.** A read, from the store or from the
  messenger, now runs at once, even while a sync of up to 15 minutes runs in the background. Only calls that really
  conflict wait: writes go one at a time (two sends keep their order, and a send cancelled while it waits never goes
  out), fetches go one at a time (two syncs never read the same chat twice over), so do writes to another service such
  as a model download, and a `store` write or a local dry run runs alone. A command running in the background refuses as busy (`mcp.busy`) only the calls it conflicts with:
  for a sync, another fetch; for a long read such as `messages transcribe`, the same command again. The messenger's
  connection still carries one request at a time, but now per request and per page, so a live read goes out between
  two pages of a sync. A call that has already answered starts no new request on the connection.
  ([ARCHITECTURE.md](../docs/dev/ARCHITECTURE.md), follows
  [cli-core#3787](https://github.com/WireCatLabs/cli-core/pull/3787) and
  [cli-core#3773](https://github.com/WireCatLabs/cli-core/issues/3773))
