### Added

- **A large top-level group is built only when the typed words name it.** `lazyCommand(name, { build, paths })`
  mounts a placeholder that `run()` builds only for a command line that names the group, and for help, `commands`,
  completion, MCP, the skill, the guide and an unknown command word, which read every command. gthb's `api` group
  (598 commands, about 50 ms) is the first user; `serviceApiPaths(options)` gives the `api` group's paths from the
  manifest. A profile's permission keys are checked against the declared paths without building the group, so
  `api.list: deny` no longer stops the CLI's own commands; a key the paths do not know builds the group, and its
  refusal reads as before. A next step into the group and a problem report of a run inside it read the group as
  built. A whole build refuses a group whose declared paths differ from what it builds. `createProgram` without
  `words` builds everything, as before.
  ([cli-core#3734](https://github.com/WireCatLabs/cli-core/issues/3734))

### Fixed

- **psl's public suffix table is built on the first site lookup, not at every start** (about 30 ms).
  ([cli-core#3734](https://github.com/WireCatLabs/cli-core/issues/3734))
