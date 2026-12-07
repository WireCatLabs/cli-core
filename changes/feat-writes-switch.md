### Added

- **Write switches: one for every WireCat tool, one per tool.** `<cli> config set writes off` stops this tool's
  writes, `<cli> config set writes.all off` stops every tool's (it is the first-run answer, "read only"). Both cap
  every profile's permissions, for the owner, scripts and agents alike, and show in `config show` under
  `store_settings`, in `doctor` as `writes`, and as the source of the `*` ceiling (`setup answer` or
  `writes switch for <cli>`). Turning a switch off works from anywhere except a read-only process; turning it on only
  from a terminal or WireCat Desktop, never from an agent's run. The per-tool list is a new `setup.writes_off` key in
  the shared config file, which older tools ignore. Tools with their own levels pass their name:
  `setupPermissionCeiling(env, command)`, `setupWritesSwitches`, `writesState`, `changeWrites`, `writesRows`.

### Changed — may break callers

- **A refused write names its fix.** A permission level, a write switch and the read-only lock refuse with the
  reasons `permission.level`, `permission.ceiling` and `permission.read-only-lock`. The message holds the line the
  owner runs, with the real profile (`gcal work config set permissions.events.delete allow`, `drive config set writes
  on`), and says an agent shows it and does not run it. `permission.level` and `permission.ceiling` also carry a
  `next` step (`permission.allow`, `permission.writes-on`), never `safe_to_auto_execute`. The ceiling refusal no
  longer sends the owner to `setup`. The MCP instructions tell an agent to show that line to the owner word for word.
  A caller that matched the old refusal text sees new words before `to allow it:`; the line after it is unchanged.
  Turning a write switch on from an agent's run is refused with `permission.owner-only`.
