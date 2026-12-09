### Changed — may break callers

- **`mcp add` installs a profile that may write without `--allow-writes` (NEED-3032).** WireCat tools read and write
  by default, with switches that turn writes off (`<cli> config set writes off`, `config set writes.all off`). So
  `mcp add <client>` no longer refuses a profile whose tools may write. It installs the server and says on stderr how
  many of its tools may write and how to turn writes off, or that writes are already off. `potential_writes` in the
  answer is unchanged. A script that counted on the refusal to stop an install checks `potential_writes` instead.

### Deprecated

- **`mcp add --allow-writes` does nothing.** It is still accepted, so existing scripts and setup lines keep working.
  Leave it out of new ones.
