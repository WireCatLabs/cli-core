### Fixed

- **An edit that replaces a message's file no longer leaves the old file's data on the new one.** The new file kept the
  old one's saved path and extracted text, so `messages attachments` could answer with the wrong file's words; a file
  the edit took away stayed listed. An older copy read after the edit put the old files and mentions back, and a copy
  that knew less of a file blanked its name and size.
- **A deleted message leaves nothing it said.** Its quote, forward, metadata, mentions, reactions, file names and links
  stayed in the store, and its own vector until the next `embed`. All go in the same write; ids, times, the sender and
  the path of a file already saved on disk stay. A later read that still finds the message brings it back whole.
- **A deleted email takes the summary a model wrote of it.** The summary stayed in the store, and its vector until the
  next index run. Messages and emails deleted before this version keep what they had.
