### Fixed

- **A shared sync prints its progress lines only when WireCat Desktop runs it** (`WIRECAT_CALLER=desktop`). A script, an
  agent or a CLI's own tests see an empty stderr on a successful `sync --json` again. The run's log keeps the counts as
  `sync.progress` either way. `messages sync` is unchanged.
