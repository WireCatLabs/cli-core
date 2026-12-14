### Added

- **`ServerSystem.running`** names the Node and the script running now when `entry` is the installer's link, so a
  caller can tell a global install from a checkout. `programEntry`, `programLink`, `startsScript`, `unitSearchPath`
  and `unitCredentialStorage` let a CLI that writes its own systemd unit start the same program the shared units do.

### Fixed

- **Schedule, serve and media-archive units survive a Node or package-manager upgrade.** A unit named the versioned
  Node and package folders (`mise/installs/node/24.24.0/…`, pnpm 11's `global/v11/<hash>/…`), which the next upgrade
  removes, and the unit then failed before any of the CLI's code ran. A unit now starts the installer's own program
  link on PATH (npm's or Bun's link, pnpm's shim), which every upgrade rewrites, when that link finds the Node running
  now; otherwise Node and the script, through mise's major-version link (`installs/node/24`) where one leads to the same
  folder. Serve and media-archive units now carry PATH for that link, and `WIRECAT_CREDENTIAL_STORAGE` as schedule
  units already did. Under mise, global npm packages live inside each Node version, so a Node upgrade still needs the
  CLIs reinstalled; the unit then follows without a further command. WireCat Desktop's pnpm shim finds Node on the
  unit's PATH, so a unit written before Desktop replaces its own Node keeps the old Node folder there.
- **A serve unit left by a removed install is pointed at the one running now.** A `serve` unit naming a Node folder
  that is gone failed and restarted every 30 seconds, archiving nothing. Any command of a global install now rewrites
  the program of such a unit on this run's folders (never a checkout's), adds PATH when it has none, reloads systemd and
  says so on stderr, as it already did for schedules. It starts nothing itself, but a unit still restarting runs the
  new program at its next restart, within 30 seconds.
