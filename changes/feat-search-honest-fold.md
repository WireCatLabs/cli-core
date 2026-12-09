### Added

- **`search all` gives the owner's own messages two slots under the first page.** A question about what the owner
  said, did or paid is answered by his own messages, which groups and channels outnumber: in the owner's real-data
  benchmark four misses had the answer in his messages and none on the page. The same question is asked again with
  `from:me`, after every other lane, and up to `OWN_HITS` (2) of those hits join the page when the same model scores
  them within `OWN_MARGIN` (0.1) of the page's best. `own: false` turns it off; a query that names `from:` or `to:`
  already says whose messages it wants.
- **A page of `search all` stretches while its hits stay close.** With `stretch` (wcat passes 25 when `--limit` is not
  given) the page grows past `limit` while each next hit scores within `STRETCH_MARGIN` (0.03) of the page's best,
  falls by less than `STRETCH_DROP` (0.015) from the hit before, and the page's text stays under `STRETCH_CHARS`
  (8,000). The thresholds come from the first 30 hits of 16 questions on the synthetic benchmark store, whose
  scores spread over 0.03 to 0.2: the margin keeps the tight head only. `nextOffset` follows the page as cut.
- **A private chat's message hit says who wrote to whom:** `direction` is `me → <the other side>` or
  `<the other side> → me`. The chat's title is the other side's name, so a line of the owner's under it read as
  theirs (two benchmark misses).
- **`RowColumn.keep`** prints a column on every row, never once in the header nor dropped as a repeat. The shared
  message rows keep their sender so: a list where every line is the owner's said `me` only in a
  `# sender_is_me: me` header, and an agent read the lines as the other side's. A row's `under` list takes a
  single record as a list of one.
- **`search all` shows at most `CHAT_HITS` (3) hits of one chat; the rest fold under the last one shown.** That hit
  carries `more_in_chat`: how many more of the chat's hits the search found, and the `search messages` command that
  lists them. The next chat's hit takes the folded one's place; with no other hit to take it, the chat's own hits
  stay, so a search scoped to one chat keeps its whole page. Channels and busy groups took nine of ten lines and
  left the private chat that answered off the page. No hit is dropped without a count. The chat that holds the page's
  best hit shows up to `TOP_CHAT_HITS` (5): when a busy group is where the thing was discussed, three lines cut the
  answer off.
- **`chat:` takes a chat as `<provider>/<account>/<chat>`,** the way a `msg:` reference holds it, and reads that chat
  in that account only. A group two of the owner's accounts joined made a bare `chat:<id>` ambiguous, so the fold's
  command names its chat this way and reads the hit's own chat, whatever `--source` the search had.

### Fixed

- **`search all`'s message lanes read the chats' coverage once per search,** not once per lane.
