### Changed

- **The vector index keeps one bit per dimension, not a float (store version 91).** Search by meaning now ranks by a
  sqlite-vec `bit[768]` index and scores its nearest 2,000 candidates again by the full vectors in `embeddings`.
  The index takes about a 20th of the float one's room, so a store's vectors and index take about 41 % less. A store
  from before 91 keeps searching its float index while the bit one fills, a few seconds at each open ("indexing the
  stored vectors … for search by meaning"); `store recover` fills it at once. Then the float rows are dropped.
  `vector_indexes` gains `format` and `building` (additive); older builds that open the store neither search nor
  fill a bit index and scan instead. A model whose width is not a multiple of 8 keeps a float index.
