### Fixed

- **`meetings show` shows the text a rule step wrote.** A step with `output: "text"`, answered by a model or by your
  agent with `recordings update`, was saved as the summary's text, but `meetings show` left that text out and the
  summary looked empty. Each summary now carries `content`, so summaries saved before this release show too.
- **`recordings rules run <rule> --meeting <ref>` exits 0 while a step waits for your agent.** Waiting for the agent
  is how a step with no AI model is written, not a failure. The run lists the recording under `waiting`, prints the
  same message on stderr, and `next` names `recordings show <ref>` and
  `recordings update <ref> "<rule>" <step> --file -` ([recordings](../docs/recordings.md#steps-your-agent-writes)).
