### Added

- **`recordingsAgentHooks(app, env)` gives a host's `scheduleCommandFor` its `pendingRecordings` and `agentInput`**,
  so a CLI wires `schedule agent … --on-pending-recordings` without copying the store reads. Both count the steps the
  schedule's agent may write, so the gate never starts a run whose input lists none. Its `agentInput` gives nothing to
  any other schedule, for the host's own inputs to follow.

### Fixed

- **A waiting step longer than the agent's input limit is cut openly, not silently**: the input says where it was cut
  and names `recordings show <ref> --json` to read it whole. Before, the scheduled run cut the input at 60,000
  characters and said the rest waits for the next run, which gives the same cut step again.
- **`recordings status` suggests `--on-pending-recordings` only in a CLI whose `schedule agent` takes it.** In a CLI
  without the gate, its `problem` names the commands an agent uses to write the waiting steps.
