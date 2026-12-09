### Added

- **`processesElsewhereWhen(command, when)` marks a command that leaves the machine only by a setting.** A call
  transcription runs a local speech model unless the owner picks a cloud engine. `when` gets the run's environment and
  the profile's settings (`ElsewhereContext`) and is asked per run: false keeps the command a plain fetch (MCP lane
  `fetch`, `fetchesOnlyAt`, relayed through serve), true makes it processed elsewhere (lane `service`, never relayed).
  Where no settings are at hand, or `when` throws, it counts as leaving. A `readonly` level and the MCP read tool let it
  run either way. Its description leaves `reaches` out, and a remote write may not take it.
- **`speechLeavesMachine({ profileSettings })` is the `when` for a command that transcribes with
  `transcriptionEngine`.** It follows the same choice: the profile's `transcribe_engine`, else `wcat models speech`,
  else the local model. `profileSettings: false` is for a CLI without `transcribe_*` settings of its own, such as
  bitrix24-cli.

### Fixed

- **A CLI with its own permission names now refuses `deny` on the keys a command always also checks.** Before, only
  the command's own key counted, so `deny messages` in linkedin-cli left `chats list`, `sync` and two `api` reads
  listed as available over MCP, and only the CLI's own hook refused them. Now discovery, the MCP call and the terminal
  run refuse each `alsoChecks` key without `when` that is `deny`, with the owner's fix line, as a messenger already does
  for the keys a command reads. A key with `when` is still only shown.
