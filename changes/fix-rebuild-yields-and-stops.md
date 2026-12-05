### Fixed

- **`conversations rebuild` stops before its time limit and says what is left, instead of failing at it.** A first
  rebuild of about 1,500 messages ran 4 minutes and then sometimes exited 9 (`command.timed-out`) after all its work
  was saved. It now stops before the deadline, as `conversations embed` does, between chats and between batches,
  answers with `left`, and the next run goes on; it gets the 5 minutes of a command that stops on its own (45 s under
  an agent). The local embedding model also gives the event loop a turn after each text: it held it for the whole
  run, so neither `--timeout`, Ctrl-C nor SIGTERM could act until the work ended.
