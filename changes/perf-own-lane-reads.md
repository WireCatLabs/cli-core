### Fixed

- **A cold `search all` no longer reads every message to find your own.** The lane of your own messages listed them by
  reading each message row of every account (about 865 MB and 9 s cold on a 9 GB store); it now reads the chat and
  `outgoing` index (40 MB, 0.3 s). Ranking them by meaning no longer reads every chunk of the account to count and
  fetch the few asked for.
