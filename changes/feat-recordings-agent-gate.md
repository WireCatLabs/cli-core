### Added

- **`schedule agent … --on-pending-recordings` starts the owner's agent only when a recording step waits for it.**
  A host that passes `pendingRecordings` gets the flag; such an agent may check every 5 minutes, and a check with
  nothing waiting costs no model call (`recordings.none-pending`). A run that ended well on the same waiting steps is
  not paid for again (`recordings.same-input`). Only steps the schedule's agent may write count: a step that names
  another agent (`"agent": "codex"`) does not wake a Claude schedule.
- **`stepsWaitingFor` and `recordingsAgentInput` give that agent its work as its first input**: each waiting step whole,
  with its system part, its prompt and the exact `recordings update … --file -` command, as many as fit, then how many
  more wait. `recordingsAgentPrompt` is the schedule's prompt; it names the commands for a run without that input.
- **`recordings status` says what waits for the owner's agent** under `agent`: the `recordings-agent` schedule, whether
  it is on, its agent, `steps_waiting`, and a `problem` with the command that starts one when steps wait and none is
  scheduled.
- **`activities create --text-file <path>` reads the comment's text from a file, or from stdin with `-`**, for every
  CRM CLI that mounts the shared command. It cannot be given with `--text`.
- **`transcriptionEngine` takes `offline`**: under `--offline`, a transcription service set in the profile or the
  shared speech setting is refused before any audio is read (`offline.refused`), with the command that transcribes on
  this computer instead.

### Fixed

- **Recording rules send a CRM comment's text on stdin, not on the command line**, where every program on the
  computer could read it and a long note could pass the length limit. Saving a rule refuses a comment to a CRM CLI too
  old to take `--text-file`, with `<tool> upgrade`; a send to one fails with the same fix.
- **`recordings show` reports what a CRM place skipped at first ended in once it was fixed**: `failed`, `proposed` or
  `outcome_unknown` as its writes are, not `done` because they were tried.
- **`recordings update` takes a `text` answer given as one JSON string**, so an agent allowed only this CLI can hand
  in a text with line breaks on one line.
