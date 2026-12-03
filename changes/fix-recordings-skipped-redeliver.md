### Fixed

- **A skipped CRM or Notion write goes out once its cause is fixed.** When the client had no linked contact (or two),
  the skipped write counted as sent and never went out. Now `recordings rules run "<rule>" --meeting <ref>` sends it,
  with the outputs already made, so no model is called again.

### Added

- **A step your agent writes can name the agent.** `"agent": "claude-code"` (or `codex`, …) on a `"model": "agent"`
  step lets only that agent's sessions write it with `recordings update`; any other caller gets
  `recordings.agent-other` and nothing is saved.
