### Fixed

- **Your own reaction and a group's new title are in the local store at once.** `reactions add`, `reactions remove` and
  `chats update --title` changed them at the messenger only, so search and `--offline` reads showed the old ones until the
  chat was read again, and WhatsApp is not seen to send your own reaction back at all.
