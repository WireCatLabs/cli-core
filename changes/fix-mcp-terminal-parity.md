### Changed — may break callers

- **The terminal now checks the profile's levels before every command, as MCP does.** `deny` on a command's key or on
  a key it reads, and `readonly` on a change of the source, stop the command before it runs, in a terminal and over
  MCP alike, for every messenger. The `store.*` keys now bind the terminal too: with `store: readonly`, `store clear`,
  `store import`, `store migrate`, `store decrypt` and `store copies delete` are refused there as over MCP, and
  `deny messages` stops `store tables list`, `store rebuild`, `store reset|clear|decrypt` and `store recover run` in
  the terminal, as the permission table always said. `ask` still asks no new question in a terminal. A CLI that
  refused these with its own `preAction` hook can drop it ([MCP and the terminal](../docs/REFERENCE.md#mcp-and-the-terminal)).
- **`attachments_show` takes `chat` as required and `message` as optional**, the terminal's order: a `msg:` locator
  goes in `chat`. An agent that passed only `message` gets a validation error.
- **`contacts unlink` is no longer an MCP tool.** Only the owner unlinks an identity; a call answers why instead of
  "no command".

### Fixed

- **An MCP permission refusal carries the terminal's fix line.** Over MCP a `readonly` or `deny` refusal, and the
  `mcp.authority` and `bot.api` ones, now say which key, its level, where it came from and the `config set` line the
  owner runs in a terminal, word for word as the terminal does; the read-only lock is refused in the terminal's words.
- **Under `<PREFIX>_READ_ONLY` tools search no longer offers the local writes every call refuses** (`tags add` and
  the others the lock stops as a change of the store).
- **`messages download` over MCP saves to the owner's `~/Downloads`** when no `output_dir` is given, not to the MCP
  server's working folder, which the agent cannot see; its description says so, and the answer's paths are absolute.
  Under `<PREFIX>_READ_ONLY` it does not: the call is refused outside a scheduled run's work folder, as typed.
- **What an agent reads names MCP fields, not terminal flags.** Descriptions and errors call `--output-dir`
  `"output_dir"` and `--offline` `"offline"`; an owner-only flag says it is the owner's, in a terminal, and a flag
  with no field over MCP (`--json`, `--yes`) says it is the terminal's. `stats charts --output` is owner-only: over
  MCP the chart tool hands the image back.
- **Option defaults are in the MCP schemas**, at the end of each option's description (`default: 1s`), the chart
  tool's `chart_kind` and `by` included.
- **`mcp serve --http` refuses to start beside a running serve of a messenger that takes one connection**
  (WhatsApp), naming `server stop` and the stdio server, instead of opening a second connection.
- **A call to `<cli> <profile> mcp serve` for a profile this computer does not have answers `not_found`**
  (`profile.unknown`, "no profile named …"), as the same command typed does, instead of blaming the sign-in.
- **A command the messenger cannot run answers why over MCP** ("this messenger cannot create a folder"), not "no
  command … did you mean".
- **`store restore` and `store decrypt` given a folder answer `validation_error`**, not an internal error.
- **A list's `query` description is no longer written twice**, and `attachments show` reads "at most 1 MiB",
  "from 1", "default 524288".

### Added

- **`availability.over_mcp` says what `ask` means for an agent**: it runs without a question, and the client's
  approval of the call is the owner's prompt (WC-MCP-7). The servers' instructions say the same.
