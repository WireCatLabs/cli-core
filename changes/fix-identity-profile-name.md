### Fixed

- **A message's sender name no longer renames a person the people list named.** Each saved message wrote its sender
  name over the identity's name, last write wins, so a source that put a stale or wrong name on a few messages made
  the name flip back and forth in `identity_revisions`. On one Slack import, 4 of a user's 34 messages carried the
  owner's name: three different people ended up named as the owner, and the same-name rule then joined them into one
  person. Now a name from the people list, a member list or a profile wins over the name a message, a reaction, a poll
  vote, a chat event or a meeting label carries; such a name only fills an identity with no name yet, or one only
  messages ever named (it still follows a rename there). A received message never gives anyone but the owner the
  owner's own full name. Stores already hit are not unmerged on their own: `wcat people unmerge` undoes each wrong
  merge, and the next people list sync puts the right name back.
