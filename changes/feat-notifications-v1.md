### Added

- **`notifications`: the tools tell you what went wrong, such as an expired sign-in or a failed sync.** After any
  command, new system events become notifications by the rules, and what is due is sent: this computer's own notice
  and WireCat Desktop at once, `email:<profile>/<address>` and `telegram-bot:<profile>/<chat>` only from a command
  you run yourself, never from an agent's call or a read-only run (those wait for your next command). Store version
  89 adds `notifications`, `notification_deliveries` and `notification_rules`.
- **Shipped rules** `sign-in` (`auth.expired`, told once in 6 hours), `sync-failed` and `notification-failed` send
  to `os` and `desktop`. Your own rules add routes, quiet hours (`"22:00-08:00"`, held and sent as one message when
  they end), `bypass_quiet` and `dedupe`. A route that leaves the computer sends at most 10 an hour; a failed send
  is tried again after 1 minute, 10 minutes, 1 hour and 6 hours, then marked failed with a `notification.failed`
  event.
- **Commands:** `notifications list` (query fields `level`, `tool`, `rule`, `read`; `--cursor`, `--limit`),
  `notifications show <id>`, `notifications mark-read <id…|all>`, `notifications retry <id>`, and
  `notifications rules list|show|create|update|delete|test`. `rules test` runs a rule over stored events and sends
  nothing. Changing a rule, marking read and retrying are the owner's: an agent caller is refused with
  `notifications.owner-only`. A bad rule file is refused with every problem, its fix and the command to run again.
- **`notificationsCommand(app)`** mounts it, as `systemEventsCommand(app)` does. `startCli` runs the notices after
  the command; `notifications: false` in the entry turns that off, and a test that replaces `io` never runs them.
