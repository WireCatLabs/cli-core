### Fixed

- **One more hit on `search all`'s first page shows the newer record of its own conversation.** Since 3.15.1 the
  fair page can put a chat message at line 10, and `later` read only the first five hits, so the next message that
  held the billed amount never reached the page. Now the first hit at lines 6 to 10 with a newer record in its own
  chat, thread or title gets that one record: at most one extra `later` line per page.
