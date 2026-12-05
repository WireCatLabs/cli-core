### Added

- **A warm embedding worker for one-shot commands.** The first command that embeds a query with a local model (a
  `search all`, a meaning search) starts a worker process that keeps the model open, and still embeds in-process
  itself. Later commands send their query over a Unix socket in `$XDG_RUNTIME_DIR/wirecat/` (folder 0700, socket
  0600) and skip opening the ONNX session. The worker holds the model only, never a store; it exits after 10 minutes
  without a request, and on a request for another cli-core version or model. Without `XDG_RUNTIME_DIR` (macOS,
  Windows, a sandbox), with no worker, a slow one or a wrong answer, the command loads the model itself as before.
  Passages (sync) always embed in-process. `WIRECAT_EMBED_WORKER=0` turns it off; tests run without it
  ([search-indexes.md](../docs/storage/search-indexes.md#in-a-one-shot-command)).
