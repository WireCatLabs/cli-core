### Added

- **`search all` gives the owner's own messages two slots under the first page.** A question about what the owner
  said, did or paid is answered by his own messages, which groups and channels outnumber: in the owner's real-data
  benchmark four misses had the answer in his messages and none on the page. The same question is asked again with
  `from:me`, after every other lane, and up to `OWN_HITS` (2) of those hits join the page when the same model scores
  them within `OWN_MARGIN` (0.1) of the page's best. `own: false` turns it off; a query that names `from:` or `to:`
  already says whose messages it wants.
- **A `search all` page at the default limit holds `DEFAULT_PAGE_HITS` (20) hits, in rank order.** A caller marks
  such a page with `stretch` (wcat passes `STRETCH_HITS` when `--limit` is not given); a limit the caller set is the
  page. No chat's hits are capped or folded: on the owner's real-data set (65 questions) a cap of three per chat with
  a "+N more" line hid the answer on 10, and in 7 agent sessions no agent ran the line's command. Twenty lines in
  rank order showed the answer on 53 of the 65, against 50 with the cap and 46 with ten lines; with the agent, 5 of 7
  answers were right by both judges, against 2 with the cap. `nextOffset` follows the page.
- **A private chat's message hit says who wrote to whom:** `direction` is `me → <the other side>` or
  `<the other side> → me`. The chat's title is the other side's name, so a line of the owner's under it read as
  theirs (two benchmark misses).
- **`RowColumn.keep`** prints a column on every row, never once in the header nor dropped as a repeat. The shared
  message rows keep their sender so: a list where every line is the owner's said `me` only in a
  `# sender_is_me: me` header, and an agent read the lines as the other side's. A row's `under` list takes a
  single record as a list of one.
- **`chat:` takes a chat as `<provider>/<account>/<chat>`,** the way a `msg:` reference holds it, and reads that chat
  in that account only. A group two of the owner's accounts joined made a bare `chat:<id>` ambiguous. A `search all`
  scoped to one chat pages through every hit, meaning's too.

### Fixed

- **`search all` finds messages for a sentence with no question word.** Plain text of `SENTENCE_WORDS` (4) content
  words or more is searched as a question is: any of its words, best match first. Before, only text that started
  with a listed question word or ended with «?» was; the rest needed every word in one message, and on the owner's
  real store that found nothing for 33 of 65 test questions («почему …», statements, recalled fragments). Quoted,
  operator, `--exact` and shorter queries still need every word. `questionLookup(text, true)` reads text this way.
- **A question's words rank by their stems, without its stop words.** Discovery (`search messages --discover` and
  `search all`) dropped «и», «я», «the» and the like from a question's terms, which had set every hit's coverage, and
  its any-word lookup ranks by the stems' bm25 alone (`stemsOnly`), not every message that holds one word as typed
  first. On the same 65 questions the words lane alone has the answer in its first 10 for 26 (was 9) and in its first
  100 for 40 (was 16).
- **A question's word finds the messages that write it in the other alphabet.** People write a brand or an acronym
  in Latin or in Cyrillic («zendesk», «зендеск»), so a question in one missed the messages in the other. Discovery
  now also looks up each term's other-alphabet spellings (respell's `latinSpellings` and `cyrillicSpellings`) that
  the store holds, at half a vote, and a message that holds only such a spelling counts it as half a word of
  coverage. On the same 65 questions the words lane alone has the answer first for 11 (was 10) and in its first 10
  for 28 (was 26); the messages lane in its first 10 for 48 (was 47); the page and the time are unchanged.
- **`search all` gives a message both lanes find both votes.** The words and meaning ranks of a message now add up
  for a question too, as for any other query; one vote let meaning's next hits bury what the words had first. The
  messages lane has the answer first for 20 questions (was 18) and in its first 10 for 47 (was 45).
- **`search all`'s message lanes read the chats' coverage once per search,** not once per lane.
- **A `chat:` title the store does not hold says so, with when each chat list was last read in full,** and names the
  one lookup that would find a newer chat (`tg <profile> chats show '<title>'`) or a sync of that chat list. Told
  only "no chat matches", an agent
  read whole chat lists and 100-message pages by hand for an answer of "not found". A `chat:` pattern that fits no
  chat no longer lists near titles, which led to answers from another chat.
