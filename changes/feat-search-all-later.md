### Added

- **`search all` puts the records that may correct a hit under it.** Each of the first five hits can carry `later`: up
  to two newer records (within 30 days, not already on the page) that follow it in the same chat or share its rare
  words, oldest first. A plan that changed shows its update under the old plan: in a test where the old booking ranked
  first, the cancellation that replaced it now sits right below it. On by default; `later: false` in the request turns
  it off. It costs at most 12 SQL statements and 1–4 ms per search.

### Fixed

- **A note hit's excerpt goes on past a short line.** When the matching line is under 80 characters (a heading such
  as "Note: New parking space"), the lines after it follow, up to about 240 characters, as a message's or a mail's
  excerpt does. `search notes` gives the same excerpt.
