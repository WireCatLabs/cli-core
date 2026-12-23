### Fixed

- **The catch-up on start no longer counts a chat as caught up when a later page failed or the time limit stopped it.**
  Only an error on a chat's first page counted. A failed page now warns with the chat and the error and counts in
  `caught_up.failed`; a chat the time limit cut short counts among those left. The next start goes on from there.
