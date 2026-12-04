### Fixed

- **A `serve` unit that keeps crashing now stops and alerts the owner.** The systemd unit carries
  `StartLimitIntervalSec=1800` and `StartLimitBurst=20`: past 20 starts in 30 minutes systemd stops it in the failed
  state, which runs `OnFailure=` (the owner's `wirecat-alert@` unit, where installed). Before, systemd's default limit
  (5 starts in 10 seconds) never tripped with `RestartSec=30`, so a serve that crashed at once restarted forever and
  nobody heard. With `RestartSec=30`, a serve that crashes on start stops after about 10 minutes; one that runs over
  a minute before each crash still never reaches the limit. `server start` and `server restart` clear the counter
  (`systemctl --user reset-failed`), so a start by hand after the fix is not refused for the rest of the 30 minutes.
  `server install` rewrites the unit.
