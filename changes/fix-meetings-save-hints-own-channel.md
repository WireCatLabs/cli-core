### Fixed

- **A channel tool's help no longer sends the agent to wcat.** The help of `messages list`, `messages context`,
  `search messages`, the messenger, calendar and CRM `search all` and the meetings `show` and `transcript` commands
  ended with "record it with `wcat facts add` or `wcat memories add`". The owner's ruling: each channel answers only
  about itself, and wcat is the one place that unifies every source. wcat keeps its own line.

### Deprecated

- **`SAVE_HELP` and `SAVE_INSTRUCTION` in `@wirecat/cli-core/meetings` are now empty strings** and go in the next
  major. No WireCat tool imports them; wcat has its own copy.
