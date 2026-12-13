### Added

- **`keepModelsWarm()` and the `WarmEmbedders` type, from `@wirecat/cli-core/mcp`.** A long-running process whose
  commands are handed no model holder calls it once and closes what it returns when it ends.

### Fixed

- **wcat's MCP server and every CLI's command server for Desktop keep the meaning model and the reranker warm.** They
  loaded the model again for each search wherever the warm embedding worker does not run (no `XDG_RUNTIME_DIR`, as on
  macOS and Windows, or `WIRECAT_EMBED_WORKER=0`), and the reranker on every call everywhere. `keepModelsWarm()`,
  exported from `@wirecat/cli-core/mcp`, gives such a process the holder the messenger MCP server already has: a query's
  model and the reranker open once, each in a child process, and close after 10 idle minutes. Passages still embed in
  the calling process. On a synthetic store with the worker off, a `search all` over wcat's MCP server took 470–570 ms
  each call before and 100–160 ms after the first. Where the worker runs, queries still go to it.
