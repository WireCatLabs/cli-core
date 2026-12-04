### Added

- **`schedule agent … --on-pending-recordings` starts the owner's agent only when a recording step waits for it.**
  A host that passes `pendingRecordings` gets the flag; such an agent may check every 5 minutes, and a check with
  nothing waiting costs no model call (`recordings.none-pending`). A run that ended well on the same waiting steps is
  not paid for again, nor one that failed three times on them (`recordings.same-input`); `schedule run` still runs it.
  Only steps the schedule's agent may write count: a step that names another agent (`"agent": "codex"`) does not wake
  a Claude schedule.
- **`stepsWaitingFor` and `recordingsAgentInput` give that agent its work as its first input**: each waiting step whole,
  with its system part, its prompt and the exact `recordings update … --file -` command, as many as fit, then how many
  more wait. `recordingsAgentPrompt` is the schedule's prompt; it names the commands for a run without that input.
- **`recordings status` says what waits for the owner's agent** under `agent`: the `recordings-agent` schedule, whether
  it is on, its agent, `steps_waiting`, and a `problem` with the command that starts one when steps wait and none is
  scheduled, or that names the steps its agent may not write.
- **`activities create --text-file <path>` reads the comment's text from a file, or from stdin with `-`**, for every
  CRM CLI that mounts the shared command. It conflicts with `--text`, is not offered to MCP tools, and refuses the
  places that hold sign-ins or state.
- **`transcriptionEngine` takes `offline`**: a CLI that passes its `--offline` gets a transcription service set in the
  profile or the shared speech setting refused before any audio is read (`offline.refused`), with the command that
  transcribes on this computer instead.
- **`recordings update` takes a `text` answer given as one JSON string**, so an agent allowed only this CLI can hand
  in a text with line breaks on one line.

### Changed — experimental

- **Recording rules send a CRM comment's text on stdin (`--text-file -`), not on the command line**, where every
  program on the computer could read it and a long note could pass the length limit. Saving a rule with a comment to a
  CRM CLI too old to take `--text-file` is refused, and a send from an existing rule to one fails; both name
  `<tool> upgrade`. Upgrade the CRM CLIs with this release.
- **`recordings show` reports what a CRM place skipped at first ended in once it was fixed**: its log row's `status`
  is now `failed`, `proposed` or `outcome_unknown` as its writes are, where it was `done` because they were tried.
- **`recordings status`, `start` and `stop` answer an `agent` object**, added to the `recordings_status` schema.
