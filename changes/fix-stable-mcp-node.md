### Fixed

- **MCP entries name Node by the stable link `~/.local/share/wirecat/node`, as `server install` does.** `mcp add`,
  `mcp config` and `bot mcp config` wrote nvm's versioned Node (`~/.nvm/versions/node/v24.19.0/bin/node`), and a
  script installed with npm under it, into the client's config, so the entry broke once that Node version was
  removed. When the stable link leads to the Node that runs, the entry now names the link for both. A link to another
  Node version leaves the paths as they are, since a native module built for this Node would not load under it. Run
  `<cli> <profile> mcp add <client>` once to rewrite an entry.
