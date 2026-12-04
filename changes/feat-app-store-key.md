### Added

- **`AppIdentity.storeKey` keeps a renamed CLI's saved data.** It is the name the CLI's saved data is keyed by, and
  `command` when unset, so every CLI that does not set it keeps its keys. A CLI whose typed word changes (linear-cli to
  `lnr`) sets it to the old word: the profile-to-account link in the shared store (read and write, also under
  `<PREFIX>_READ_ONLY`, `account rename` and `account remove`) and its systemd schedule units stay found. Its entry in
  the store's client list moves to the new word, so an upgrade's lockout notice names `lnr upgrade` and never the old
  word. Usage lines, hints, MCP server names, run records and events keep the typed word. `storeKeyOf(app)` gives the
  key; `StoreOptions.storeKey` takes it, and a CLI that calls `documentIngestion` or `openStore` itself passes
  `storeKeyOf(app)` there.
