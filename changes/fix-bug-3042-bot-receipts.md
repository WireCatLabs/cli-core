### Added

- An `other` bot notice may name its message (`messageId`) and why it failed (`errors`: the messenger's code, title and
  details). `bot watch --events` prints both.

### Fixed

- **`bot watch` keeps what happens to a stored message.** A delivery or read receipt, a person's reaction and a vote
  were only printed; they are now saved on the message, as `watch` does for a personal account.
