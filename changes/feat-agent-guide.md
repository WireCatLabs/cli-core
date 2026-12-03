### Added

- **`session start` offers the guide for AI agents.** When no copy of the CLI's skill is installed, it asks the person at
  the terminal and installs it on a yes. With nobody at a terminal it installs nothing and names `skill install` as the
  next step. This is for the CLIs that sign in with a token.
- **`doctor` reports the guide for agents.** `skill.targets` gives each installed copy's version and state, and a missing
  or old one is a line on stderr with the command that fixes it.
- **`commands info <path> --brief` gives one line per argument and flag**, in place of the whole contract; with `--json`
  the same lines are in `lines`.
