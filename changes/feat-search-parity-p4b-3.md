### Added

- **`search meetings` finds a meeting by its title and by a participant's name:** `miner` finds the meeting
  "AsicMinerValue", and `quarterm` finds a meeting with Zebulon Quartermaine, when that participant is linked to a
  person. A title or name holding the word whole comes first, then a word that starts with it, then a 3+ letter piece
  inside a word, newest first in each, and all of them after every transcript, chat and summary passage. Such a hit has
  `scope: "title"`, and its excerpt is the title or the name. `exact:` keeps whole words only. A query with `OR`,
  `-word`, a wildcard or `from:` reads the meeting text alone, as before. `search all` keeps its own meeting title lane.
