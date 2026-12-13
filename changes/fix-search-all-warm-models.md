### Fixed

- **`search all` in the tg and max MCP servers loads the meaning model once, not on every call.** Its notes, events
  and records lanes made a holder of their own for each search and closed it at the end, so each call loaded the model
  again. The messenger MCP server turns the warm embedding worker off, so nothing hid that. `searchAll` now takes the
  server's warm holder, the one the messages lane already used, and closes only a holder it made itself. A model the
  holder keeps runs in a child process under the same key as the messages lane's, so the server holds one copy and
  closing it gives the memory back. In real stdio sessions over a synthetic store (EmbeddingGemma 4-bit, notes only),
  the calls after the first took 365–570 ms each before and 54–91 ms after. The first call takes about 100 ms longer
  (550–580 ms), since it starts the child. After, the server stays near 290 MB, with the model in a 640 MB child.
