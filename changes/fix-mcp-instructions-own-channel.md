### Fixed

- **A messenger's MCP server now names only its own channel and tools.** The instructions tg, max and wa send to an
  agent start a text search with `search messages` in that messenger, and no longer send the agent to `search all`
  (which adds notes), to wcat's mail search or to wcat's `facts_add` and `memories_add`. The owner's ruling: each
  channel answers only about itself, and wcat is the one place that searches every source.
