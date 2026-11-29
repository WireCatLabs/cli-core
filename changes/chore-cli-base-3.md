### Added

- **cli-core accepts `@wirecat/cli-base` 3.0.0 as well as 2.x.** The peer range is now `^2.0.0 || ^3.0.0`, so a CLI
  moves to cli-base 3 when it is ready. cli-core's code is the same and typechecks against both. cli-base 3 lets a
  manifest's `desktop.search`, `desktop.settings` and `desktop.storeInfo` hold a value, so a CLI's own code typed on
  `Manifest` that expects `null` there changes only when that CLI bumps cli-base. cli-core is built and tested against
  3.0.0; `devices` is now a resource word, so the command lint's baseline no longer lists `account devices`.
