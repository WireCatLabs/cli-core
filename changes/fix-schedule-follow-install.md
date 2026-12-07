### Fixed

- **A schedule whose install moved runs again after the next command.** A schedule's timer names Node and the CLI's
  script by absolute path. A move to another installer (from nvm's npm to pnpm, say) deleted that script, and every
  run then failed with `Cannot find module` before any of the CLI's code ran, so `schedule list` still showed the
  last success and no failing notice appeared. Any command from a global install of npm, pnpm or Bun now points a
  systemd unit or launch agent whose program is gone at the install running now, and says so on stderr. It changes
  only the program: the schedule file's seal stays, and a timer the owner stopped stays stopped. On Windows the
  task is not read on every command; `schedule resume <name>` writes it again.

### Added

- **`followInstall`, `globalRoots`, `isGlobalInstall` and `stablePackagePath`** are exported, so a CLI's own timers
  follow the install the same way.
