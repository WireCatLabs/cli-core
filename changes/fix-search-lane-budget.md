### Fixed

- **`search all` no longer runs up to a minute past its deadline.** Since 3.20.1 each word lane (messages, mail,
  notes, events, memories, people) could take 60 s from its own start, and the lanes run one after another. A lane
  now gets the smaller of 60 s and the time left before the command's deadline, less a second to answer; notes and
  documents share one limit. A lane with no time left is not read and is named in `# missing` ("the command's
  deadline left no time for it"). Without a deadline each lane still gets 60 s. The meaning search before a lane's
  word search is not counted in its limit. A run cut this way does not claim that no record holds a word.
