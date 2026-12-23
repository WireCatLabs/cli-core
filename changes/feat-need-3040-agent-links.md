### Added

- **An agent links and unlinks tasks itself, and the link keeps its name.** `tasks link` with a `task:` target refused an
  agent on MCP, and recorded an agent in a terminal as the owner. `store.tasks.linkTask` and `unlinkTask` now take
  `{ bot }`, and `tasksService().link` takes `agent`. The task's events name who did it.
- **`linkMeetingProject` takes `by: { bot }`: an agent that links a meeting to a project itself.** The link is confirmed,
  and its new `author` field is the agent's name. `by: "agent"` still only proposes.
