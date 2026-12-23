### Fixed

- **`server stop` no longer says `stopped: true` while `serve` still runs.** With a `--timeout` above 30 s it answered
  that when `serve` had not ended in time, and `server restart` then exited 0 without a restart. Both now look for about
  20 s and then fail with `timeout`, naming the process that still runs. The same holds for `mcp server stop`.
- **`serve` and a schedule's run get the time their own shutdown needs.** The process was ended 5 s after SIGTERM, so a
  connection slow to close left `serve`'s lock behind, and a schedule stopped while its command took up to 10 s to end
  left that command running and kept no result. A command that ends itself after a signal now has 12 s; any other keeps
  5 s, and a second signal still ends it at once.
- **`server stop` and `server uninstall` see a unit that systemd is about to start again.** In the 30 s pause before a
  restart `stop` answered that there was nothing to stop, and `uninstall` removed the file, while systemd started
  `serve` again.
