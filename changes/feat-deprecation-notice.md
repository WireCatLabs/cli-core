### Added

- **`upgrade` and `doctor --online` say when npm deprecated a WireCat package.** They name this tool's package when
  its latest version is deprecated, and every WireCat CLI installed beside it that is (today `@wirecat/cli-memo`),
  with npm's message and the command that removes it. `upgrade` adds that upgrading does not change a deprecation of
  its own package. The lines go to stderr and the answer gets a `deprecated` list only when there is something to
  say. Plain `doctor`, the daily notice and every other command ask npm nothing new, and a failed request says
  nothing ([how it finds the other CLIs](../docs/dev/ARCHITECTURE.md#package-upgrades)).
