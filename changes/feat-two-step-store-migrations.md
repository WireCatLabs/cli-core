### Added

- **`store check` names the CLIs a store migration will lock out, before it runs.** When the next open of the store
  raises its `minCompatible`, the check warns with each recorded CLI that speaks less and the `upgrade` to run. Until
  now this was said only after the migration.
- **A store rename goes in two steps** ([architecture](../docs/dev/ARCHITECTURE.md#adding-a-migration)). An expand
  version adds the new form and keeps `minCompatible`. A later contract version raises it and names the expand version
  in `contracts`, which a release must have shipped at least 30 days before. A test checks every raise after version
  79, and `emergency: "<reason>"` lets one through with its reason printed.
