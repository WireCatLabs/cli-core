### Fixed

- **Every hit on `search all`'s first page shows the newer record of its own conversation.** Since 3.15.1 the fair
  page can put a chat message at line 10, and `later` read only the first five hits. The next message, which held
  the billed amount, then never reached the page. Now a hit past the fifth gets its own conversation's newer record
  too: a message the next message of its chat, a mail the last mail of its thread, a document the newest document
  under its title. Records that only share rare terms with a hit are still looked up for the first five hits only.
