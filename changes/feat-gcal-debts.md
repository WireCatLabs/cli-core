### Added

- **`calendarIn` is exported from `@wirecat/cli-core/calendar`.** A CLI finds a stored calendar by its number, the
  provider's id or its title, as `calendars sync` does, instead of refusing a number.
- **`retired` on a CLI's `CommandPermissions` retires a permission key**, as in
  `{ ...commandPermissions({ … }), retired: { "sharing.notify": "what replaced it" } }`. A saved key from the map is ignored, and a command
  warns with what replaced it and the `config unset` that removes it, instead of refusing to run. `config set`
  and `--permission` still refuse the key, and a typo is still refused.
- **`oauthSessionCommand({ statusFields })` adds fields to `session status`.** They are read from the scopes saved on
  this computer and placed after `scopes`, with and without `--check`, so a CLI no longer replaces the status action
  to show what its sign-in allows.
