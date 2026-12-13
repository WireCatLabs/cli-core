### Fixed

- **A run with the shared store moved to a temp folder keeps its own state off the owner's.** A test run set
  `WIRECAT_STATE_DIR` to a temp folder but not wcat's own `WCAT_STATE_DIR`, and its run records landed in the owner's
  real `~/.local/share/wcat/runs` on 2026-12-13. This is the other half of 3.21.2's rule. Now `run()` and `startCli`
  give such a run `<store folder>/<command>-state` as `<PREFIX>_STATE_DIR` (`wcat-state`, `tg-state`), with one
  stderr line that names the variable to set. It applies only when the store (`WIRECAT_STATE_DIR` or `MESSAGING_STORE`)
  is under the system temp folder, `/tmp` or `/var/tmp`: an owner who keeps the store on another disk is a normal run
  and keeps the tool's state where it was. An explicit `<PREFIX>_STATE_DIR` always wins, and a moved `HOME` or XDG
  folder already moves the tool's state with it.
