### Fixed

- **A run for an MCP client is no longer stopped at a deadline nobody set.** A tool call ended at 30 s, or at 45 s
  when the command was cooperative, because a client was assumed to give up at about 60 s. A client that wants less
  stops the call itself, `--timeout` and `<PREFIX>_TIMEOUT` still set one, and a terminal keeps its own defaults, so a
  command that takes minutes now answers what it did instead of failing at a limit its caller never chose.
