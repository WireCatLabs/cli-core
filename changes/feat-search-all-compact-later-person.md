### Added

- **`search all` puts a named person's private chat on top.** Messages never hold their own chat's or sender's name,
  so "when is the cupping at Boss Shen's shop?" missed the chat with Shen Xinyi. A question word of 4 or more letters
  that is a whole part of a contact's own name (not an alias, and not a relation such as "sister"; names of at most 3
  words, with a private chat) now runs the same messages search inside that chat, the name left out, and its first 3
  hits go on top of the messages; the other hits follow. At most 2 people. Not for `--quick`, `--exact`, a query with
  fields, or the messenger's server alone.
- **A compact row can show a list under it.** `RowShape.under` draws a list field of each item as indented lines below
  its row (`  later: <ref> · <time> · <start of the text>`), cut to 120 characters, whole with `--full`.

### Fixed

- **`--quick` leaves out `later`.** Search while typing reads words only and writes nothing; the later lookups' cost
  on a cold cache was never measured.
