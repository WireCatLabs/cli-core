### Fixed

- **`search all` reads less of a large store and does not read the meeting vocabulary once per meeting account.** Each
  search drains the mail index once per mail query, and that drain checked the text of every email attachment for
  ones not cut into pieces yet: about 50 MB of a 5 GB store, nine times per search. It now picks the attachments
  without pieces from the indexes first and reads only their rows. Garbled-spelling search over meetings read the
  whole meeting word list (80,000 words, about 100 ms) for every meeting account; one open store now reads it once and
  again only after the store changes. On the owner's store a warm `search all` went from 2.20 to 1.98 s (median of
  16), and one search reads 338 MB of the store instead of 377 MB, which is what a first search after a restart pays
  for. Results are the same.
