### Added

- **Recording rules send their outputs.** A run now writes a comment and tasks to the client's contact in HubSpot,
  Attio, Bitrix24 or amoCRM, a page in Notion, or a Markdown note in a folder, as the rule's `deliver` says. Each write
  is sent once and logged. A failed one says why and how to fix it, and `recordings retry` sends it again; one that may
  have arrived is never sent twice by itself. With `ask_first`, `recordings confirm` sends a proposal, edited or not,
  and `recordings reject` drops it.
- **`recordings update` takes your agent's answer** for a step with `"model": "agent"`. `recordings show` gives the
  agent the prompt; the next run goes on with the later steps. A scheduled agent under the read-only lock may run it.
