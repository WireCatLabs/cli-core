### Added

- **A CLI can add search words to a command, a shared one too, and `ref` to its own show commands, over MCP only.**
  `searchWords(command, ["page"])` adds words that tools search finds the command by, beside its help's examples.
  Only search reads them, so a shared command's help, examples and behaviour stay cli-core's and the shared contract
  check is unchanged. `takesRef(command)` lets an agent give a CLI's own show command its first argument as `ref`, as
  cli-core's show commands already take it; the command line keeps its plain argument. Both servers read them, the
  app server (`appMcpCommand`) and a messenger's. `searchWords` and `takesRef` are experimental.
- **"unread mail" finds mail's `review`** in tools search, among the first two: `review` now has the search word
  `unread`. Before, `inbox` ranked first, and over MCP it refuses an agent without `--offline` and points to
  `review --new`.
