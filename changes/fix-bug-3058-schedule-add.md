### Fixed

- **A new schedule whose timer cannot be turned on is not kept.** When systemd or launchd refused the timer, the command
  failed but the schedule stayed: lists showed it with a next run, it never ran, and adding it again was refused in a
  tool that takes a name once. Now the failed add leaves nothing, so the same command works once the cause is fixed.
