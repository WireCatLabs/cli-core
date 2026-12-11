### Fixed

- **A run with the tool's folders moved keeps off the owner's real store.** A run that set `<PREFIX>_STATE_DIR`,
  `_CACHE_DIR` or `_CONFIG_DIR` but not `WIRECAT_STATE_DIR` or `MESSAGING_STORE` still opened the shared store in the
  owner's home: cli-testing's brief-list.ts wrote 50 invented messages there on 2026-12-11. Now `run()` and `startCli`
  give such a run its own store in `<moved state folder>/wirecat-store` (the cache or config folder when the state one
  did not move), with one stderr line that names `WIRECAT_STATE_DIR` to choose another. `WIRECAT_STATE_DIR` and
  `MESSAGING_STORE` always win, a run with nothing moved is unchanged, and a moved `HOME` or XDG folder already moved
  the store with it. The same notion of a moved run as the keyring's
  ([WC-SECR-24](https://github.com/WireCatLabs/cli-base/blob/main/docs/standards/security.md#wc-secr-24--a-run-with-moved-folders-shares-the-owners-keyring-entry-and-never-deletes-it)),
  limited to the tool's own folder variables: a permanent custom `XDG_CONFIG_HOME` must not hide the owner's store.
