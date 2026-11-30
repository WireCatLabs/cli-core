### Added

- **`indexAfterSync` is exported**, with its `SearchUpkeep` and `NotIndexed` types, as 3.6.0 said. 3.6.0 left it out
  of the stable `.` entry point.

### Fixed

- **Every CLI has `store migrate`, which the search hints name.** A search told the user to run `<cli> store migrate`,
  but a CLI that mounted no migrate of its own had none (asterisk, files, linear, mail, notion, wordpress, ydisk).
  `createProgram` now adds cli-core's `store migrate` after the CLI's own commands and `configure`: into the CLI's
  `store` group when it has one without `migrate`, or as a new `store` group beside `store info` and
  `store recover`. A CLI that mounts its own `store migrate` keeps it, and gets no second one. A CLI that had no
  `store` group now also has `store info` and `store recover`, so a damaged-store failure names `store recover` in
  every CLI. A CLI's command docs, manifest and help snapshots change with its next cli-core bump.
