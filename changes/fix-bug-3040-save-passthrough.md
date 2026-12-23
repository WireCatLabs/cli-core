### Fixed

- **Messages read by time, by topic or as comments are saved, as a plain `messages list` always was.** `messages list`
  with a start or an end time or a topic, `messages comments` and a moderation check printed what the messenger
  answered and left the local store without it. A comment is saved in the channel's discussion group, which may be a
  chat the store did not know. None of these marks a stretch of history as complete.
- **A scheduled message sent now (`messages scheduled send`) is saved under its new id**, as any other send.
