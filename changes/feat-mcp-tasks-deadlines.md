### Added

- **A long command answers an MCP client that supports tasks with a task at once.** A client that declares the
  tasks extension (`io.modelcontextprotocol/tasks`, MCP 2026-07-28) on its request gets a task back for a cooperative
  or resumable command, or one marked long with `runsLong` (`messages transcribe`, and `messages list`, `inbox` and
  `review` with `--transcribe`). The command keeps running under the bound a terminal gives it, and the client polls
  `tasks/get`, or stops it with `tasks/cancel`. Any other client keeps today's answer: 45 s for a cooperative command,
  `partial` with `next` for a resumable one. Designed in [cli-core#3773](https://github.com/WireCatLabs/cli-core/issues/3773),
  after [cli-core#3664](https://github.com/WireCatLabs/cli-core/pull/3664) by Lyapsus.
- **A long command that cannot be split tells a client without tasks that it started.** The answer names the run and
  `runs show <id>`, whose record is on disk while it runs, and the command keeps going.
- **Only long commands take a `timeout` over MCP**, and their help says how long they take, what their limit does and
  how to go on. `long_command_timeout` in the shared config (`config set long_command_timeout 20m`, the owner's only)
  sets that limit once for every CLI on the computer; `--timeout` and `<PREFIX>_TIMEOUT` still win. Without it, a long
  command that cannot be split gets 5 minutes at a terminal instead of 30 s.

### Fixed

- **The next MCP call waits for a cut-off command to stop.** A command its deadline or a cancel cut off, which ignored
  the signal, kept running on the shared connection while the next call started beside it. The personal, bot and
  app servers now answer at once and hold the next call until the command and the adapter calls it left have
  stopped, up to 60 s, and wait the same before they close. The app server now runs its calls one at a time, as the
  others do.
