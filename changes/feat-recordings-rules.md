### Added

- **Recording rules and their prompts, saved and checked (store version 88).** `recordingsCommand` mounts
  `recordings rules list|show|create|update|delete|export|import`: the owner's rules for what WireCat makes of
  recorded calls and meetings (sources, which recordings, steps with prompt, model and output shape, destinations,
  limits). A new rule gets a daily limit of 1,000,000 tokens, changed with
  `update --field tokens_per_day=<n>`. A rule that fails
  its check saves nothing and lists every problem with where it is, the fix and the command to run again
  (`details.problems`). Changing a rule is the owner's alone. Prompts are `templates` on channel `ai` under
  `prompt/<name>`, with five built in (English and Russian) and the new `templates create` and `templates delete`.
  New tables `recording_rules` and `recording_outcomes` (additive, minCompatible 79). Running rules follows in the
  next releases. See [recordings.md](../docs/recordings.md).
- **`templates` lists prompts too.** `templates list` answers prompt rows on channel `ai` beside the message
  templates, and `--channel` is no longer required for a prompt (`prompt/<name>`); a message template still needs it.
