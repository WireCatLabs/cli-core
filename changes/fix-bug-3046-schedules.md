### Fixed

- **A schedule's run ends when its command ends.** It waited until every process that command left behind had closed
  its output, so one background process held the run, and with it the schedule, for good. It now waits 5 s.
- **A run whose program is not there is recorded**, with the cause in its log. It failed on the log it had not written.
- **A one-off stopped while it waits for the keyring or a rate limit is kept.** It was removed with its work undone. It
  stays in `schedule list`, off its timer, and `schedule run` runs it.
- **A schedule refused before its first run shows as failing**, with the reason. Nothing showed it had not run.
- **A run that cannot be recorded fails no command.** A full disk turned a finished send into a failure, or took the
  place of the real error. The command now warns once and keeps its own result.
- **`mcp` for every profile ends a profile's server that does not stop.** It waited for it without a limit, on shutdown
  too. A server with a call still running is no longer closed as idle.
- **A program that prints more than 1 MB to a schedule no longer fails it without a cause.** The limit is 64 MB, and
  passing it is named.
