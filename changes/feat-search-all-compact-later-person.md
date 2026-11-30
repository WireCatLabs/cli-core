### Added

- **`search all` puts a named person's private chat on top.** Messages never hold their own chat's or sender's name,
  so "when is the cupping at Boss Shen's shop?" missed the chat with Shen Xinyi. A question word of 4 or more letters
  that is a whole part of a contact's own name (not an alias, and not a relation such as "sister"; names of at most 3
  words, with a private chat) now runs the same messages search inside that chat, words and meaning, the name left
  out. Its first 3 hits go on top of the page, above every source's best hit; a hit inside a period the question
  names still leads. At most 2 people; it never removes a hit. Not for `--quick`, `--exact`, a query with fields, or
  the messenger's server alone. In a test where 4 questions found neither the old fact nor its correction in the top
  50, both now show at rank 1 or 2. It costs about 180 to 320 SQL statements and 60 to 130 ms per search that
  names a person, 4 to 8 statements otherwise.
- **A compact row can show a list under it.** `RowShape.under` draws a list field of each item as indented lines below
  its row (`  later: <ref> · <time> · <start of the text>`), cut to 120 characters, whole with `--full`.

### Fixed

- **`--quick` leaves out `later`.** Search while typing reads words only and writes nothing; the later lookups' cost
  on a cold cache was never measured.
