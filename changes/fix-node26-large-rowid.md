### Fixed

- **Deleting a message works on Node 26.14.** That Node throws when SQLite's last row id is above JavaScript's safe
  integers, which the word index leaves behind on a deletion, so the store undid the write and the message stayed.
  Nothing changes on Node 22 and 24.
