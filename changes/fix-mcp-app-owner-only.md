### Fixed

- **A command kept off MCP answers why over a service CLI's MCP server too**: a call to an `mcp: false` command
  (beeline's `meetings download`, say) says it is not offered over MCP and that the owner runs it in a terminal, as the
  messenger servers already did, not "no command … did you mean".
