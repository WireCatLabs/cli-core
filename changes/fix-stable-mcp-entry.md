### Fixed

- **`mcp add`, `mcp config` and `bot mcp config` name the package's pnpm link, not its versioned store folder.** The
  MCP entry written into Claude Code, Codex or another client named the script inside
  `<global>/.pnpm/<package>@<version>_…/`, which an upgrade or `pnpm store prune` removes, and the client then could
  not start the server. The entry now names `<global>/node_modules/<package>/…`, the link pnpm repoints on every
  upgrade, as `server install` does since 3.13.1. Run `<cli> <profile> mcp add <client>` once to rewrite an entry.
