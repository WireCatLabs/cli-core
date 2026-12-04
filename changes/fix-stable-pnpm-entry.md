### Fixed

- **`server install` names the package's pnpm link, not its versioned store folder.** pnpm 11's launcher runs the
  script inside `<global>/.pnpm/<package>@<version>_…/`, so the systemd unit and the launchd job named that folder,
  and the service failed once an upgrade or `pnpm store prune` removed it. The unit now names
  `<global>/node_modules/<package>/…`, the link pnpm repoints on every upgrade, when that link leads to the same
  script. Installs with npm, nvm or from a checkout are unchanged.
