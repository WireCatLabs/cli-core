### Fixed

- **`search all` reads less from disk for a question with words and a filter.** Three statements did far more work
  than their answers needed. On the owner's store, measured statement by statement with the same inputs and the same
  rows returned: (1) a word's sender and chat check read whole message rows; it now reads the scope index. Together
  with (2), the messages words statement went from 2.3 s to 0.4–0.5 s cold and from 0.6 s to 0.09 s warm. (2) The
  attachment branches walked every message attachment's index entry; they now start from the attachments the word
  index matched. (3) The links of each note found read the whole links table, a hundred times per search: from 0.5 s
  to 0.03 s cold. Ranking the notes of a filter by meaning checks each note once instead of once per chunk:
  from 1.0 s to 0.3 s warm.
