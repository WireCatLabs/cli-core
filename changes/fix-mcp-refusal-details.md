### Fixed

- **An MCP refusal before the run keeps its reason and key.** A command refused over MCP by its permission level now
  answers with the reason `permission.level` and `details.permission`, as the terminal does, and the CLI's own reasons
  and detail keys. It answered `access.denied` with no details, so an agent could not tell which key to name.
