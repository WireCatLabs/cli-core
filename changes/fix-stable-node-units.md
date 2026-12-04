### Fixed

- **`server install`, `schedule install` and the daily media archive timer name Node by the stable link, not nvm's
  versioned folder.** When `~/.local/share/wirecat/node` leads to the Node that runs the command, the unit's
  `ExecStart`, a script inside that Node's folder and the PATH a schedule saves name the link, so `nvm uninstall` of an
  old version no longer leaves a unit pointing at a removed folder. With no link, or a link to another Node, the paths
  stay as before. A unit installed earlier keeps its old path until it is installed again.
- **`server install` and `schedule install` alert the owner on failure when the owner installed
  `wirecat-alert@.service`.** The unit gets `OnFailure=wirecat-alert@%n.service` when that template unit is in the
  systemd user folder, and names nothing otherwise. A serve unit restarts with `RestartMode=direct`, so a crash it
  restarts from raises no alert; the alert comes when serve stops for good.

### Added

- **`stableNodeLink`, `stablePaths`, `stableSearchPath`, `alertOnFailure` and `ALERT_UNIT`**, so a CLI that writes
  its own unit (wcat's import timer) names Node and the alert the same way.
