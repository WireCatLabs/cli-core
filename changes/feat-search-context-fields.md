### Added

- **A message is found by its chat's title, its sender's name and its local date, as well as by its text.** In a
  query of two words or more, a bare word that the message's text lacks matches the title of its chat, the name of
  its sender, or its day (a year, or a month's name in any form: «декабрьский», «январь»). The message still needs one
  query word in its own text, and it ranks after the messages that hold every word themselves. A word in more than
  200 titles or names matches by text only; `exact` and `text:` stay text-only. Discovery questions give such words
  half the weight of a word in the text. The words are looked up at query time, so a store needs no rebuild and a
  renamed chat is found by its new title at once. See [query language](../docs/search/query-language.md).
- **A message's meaning vector is embedded with its chat's title, sender's name and local day above its text.** On a
  benchmark of 225 questions over a synthetic store, a key record reached the top 5 for 179 questions instead of 162.
  Every message's hash changes, so the next `conversations embed` (or its timer) re-embeds the messages, up to its
  budget per run; the old vectors answer until they are replaced. A renamed chat, or a run in another time zone,
  re-embeds its messages the same way.

### Fixed

- **The excerpt of a note, event, transcript or long message shows the place that holds the most query words**,
  not the first line or the first word found.
