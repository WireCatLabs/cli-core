### Fixed

- **A stopped write through `serve` no longer reads as cancelled.** After Ctrl-C or a `--timeout`, a send that `serve`
  was already running answered `cancelled`, though the message could have gone out. It now answers `outcome_unknown`.
- **A reply rule asks for a chat again after a lookup that failed.** One dropped connection silenced the rules in that
  chat until `serve` was restarted.
- **`serve` started by `server start` without a unit starts the new version itself after an upgrade.** It stopped "so it
  starts again", and nothing started it. At a terminal it now says to start it again.
- **The catch-up on start names a chat it did not read back in full.** A chat that received more than 500 messages while
  `serve` was down counted as caught up; the notice names it, and `caught_up.cut` counts such chats.
