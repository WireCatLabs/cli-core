### Fixed

- **A schedule's timer finds Node when it starts an installer's link.** Under npm with mise or nvm, `schedule command`
  and `schedule agent` wrote a systemd unit (or launch agent) that starts npm's link, whose `#!/usr/bin/env node`
  looks for Node on PATH; systemd's and launchd's PATH have none, so every run failed with status 127 before the CLI
  started. The timer now sets the PATH the schedule saved, as serve units do. A timer written without it gets that
  PATH at the next command outside a scheduled run, which says so on stderr; nothing to do by hand.
