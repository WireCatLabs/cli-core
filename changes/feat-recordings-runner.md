### Added

- **Recording rules run.** `recordings start|stop|status` process new calls and meetings in the background, off until
  the owner starts it. `recordings rules run` does it now, and `recordings rules test` shows what a rule would take, its
  tokens and its prompt, and saves nothing. `recordings list` and `recordings show` are the run log. The results are
  kept on the recording, where search finds them; a CRM, Notion or folder destination is logged as skipped for now.
- **Every failure of a rule says what happened, to which recording, why, and the command that fixes it.** A limit adds
  the tokens used, the limit and when it resets (`recordings.limit-reached`).

### Fixed

- A wrong value in a recording rule no longer prints the field's name twice, and a limit's error says its range.
- A rule whose step names an address the AI settings refuse (Ollama off this computer) is refused when it is saved.
