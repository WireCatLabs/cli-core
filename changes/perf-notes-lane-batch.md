### Fixed

- **`search all` and `search notes` read the notes they rank in a few statements, not one or two per note.** Each
  note found by meaning looked up its first chunk with its own statement, and each candidate document was read by
  its own `SELECT`, three times a search (meaning, the filter check and the words list). They are now read with one
  statement per table and one first-chunk lookup per answer of the vector index. On a synthetic test store a
  `search all` runs about 345 fewer statements (705–892 before, 360–549 after); every hit and its order are the same.
