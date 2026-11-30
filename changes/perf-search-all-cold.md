### Changed — experimental

- **`search all` reads only the rows of the page it shows.** A 3-letter word start (`ana`) names thousands of
  candidates, and the messages and mail lanes read the row of every one before they kept 20: 12 and 28 MB per search
  on the cold benchmark store. Their order is the word index's tiers and bm25, then the newest first. Both now come
  from indexes, so the candidates are cut to the page and every tie at its edge before any row is read. The scope
  (account, chat, sender, deleted) and the total are checked from an index too. The hits, their order, scores, tiers
  and totals stay the same.
- **The people lane reads indexes, not every message of a person.** Its chat and small-group ties read every message
  a found person wrote, and every message of their private chats, to learn who wrote and where: 38 MB per search.
- **Store version 82** adds the indexes this needs: `messages (sender_identity_id, outgoing, chat_id)`, which replaces
  `messages_by_sender_identity_id`, `messages (chat_id, outgoing, sender_identity_id)`, `messages (sent_at)`,
  `emails (coalesce(sent_at, received_at))`, and a scope index on each that starts with the row's key. It is
  additive, `minCompatible` stays 79.
- **The store's upkeep works out people's kinds.** A sync clears the stored kind of the people it touches, and a
  read-only search could not store them again, so it worked out every found person's kind in memory, reading all
  their mail and messages. The upkeep that runs after a sync, in `serve`'s idle slice and in `store migrate` now
  works them out too, so a read-only search finds them stored. Closing a writable store leaves them to that upkeep.
- **The people lane of `search all` has the same time limit as the other lanes** (2 s), checked between its
  statements. `people.list` takes it as `timeLimitMs`; without it a list runs to its end, as before.
