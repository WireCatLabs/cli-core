### Changed — experimental

- **`search all` reads far less of the disk for the people it finds.** The people list asked whether each found
  person wrote in a private chat or a small group through an index that held only the sender, so it read every
  message that person ever wrote: 37 MB per search on the cold benchmark store. Store version 82 replaces that index
  with `messages (sender_identity_id, outgoing, chat_id)`, which answers the question by itself. It is additive,
  `minCompatible` stays 79.
- **The store's upkeep works out people's kinds.** A sync clears the stored kind of the people it touches, and a
  read-only search could not store them again, so it worked out every found person's kind in memory, reading all
  their mail and messages. The one upkeep that runs after a sync, in `serve`'s idle slice and in `store migrate` now
  works them out too, so a read-only search finds them stored. Closing a writable store leaves them to that upkeep.
- **The people lane of `search all` has the same time limit as the other lanes** (2 s), checked between its
  statements. `people.list` takes it as `timeLimitMs`; without it a list runs to its end, as before.
