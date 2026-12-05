### Fixed

- **A recordings step on the shared model goes to your agent while no AI model is set.** A step with
  `"model": "default"` (or no `model`) used to stop every `recordings rules run` with `recordings.model-not-set` when
  `models ai set` was never run. It now waits for the owner's agent as a `"model": "agent"` step does: the run marks
  it `pending`, the scheduled `--on-pending-recordings` agent sees it, and `recordings update` takes its answer. Once
  a model is set, the next run calls it. A step with its own `{provider, model}` never goes to the agent. `rules show`
  and `rules test` print who writes each step (`writers`, and a line such as `step note: your agent writes it (no AI
  model is set; …)`). A bare model id such as `"model": "gpt-4o"` is refused at create with the shape that works
  ([recordings.md](../docs/recordings.md#steps-your-agent-writes)).
