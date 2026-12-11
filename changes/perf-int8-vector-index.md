### Fixed

- **Search by meaning ranks by an int8 vector index, and reads about a quarter of the bytes (store version 95).**
  Each embedding model's sqlite-vec index now keeps one signed byte per dimension (`int8`, quantized by
  `vec_quantize_int8(…, 'unit')`; every stored vector has length one, so nothing is clipped) in a new table,
  `vector_index_int8_<id>`. A search takes the nearest 200 candidates (or four times its limit) and scores them again
  by the full vectors in `embeddings`; it asks for more only when filters drop candidates, and no longer widens to
  4,096 and then scans every vector. On 438,892 real message vectors (EmbeddingGemma) this kept recall@10 at 1.000
  with and without a chat and month filter, made a cold search 2.3× faster (3.1 → 1.3 s) and the index 3.6× smaller
  ([cli-testing `performance/search/ann-in-sqlite`](https://github.com/WireCatLabs/cli-testing/tree/main/performance/search/ann-in-sqlite)).
  It is one index per model, so it serves every search that ranks there: messages, images, conversations, mail,
  notes and documents, content posts, tracker items and CRM activities.
- **The store migration is one way.** `vector_indexes` gains `format` and `building` (additive; `minCompatible` stays
  79). On each writable open a store from before 95 fills the int8 index for about 2 s ("indexing the stored vectors
  of … — a few seconds in each run until done; search works meanwhile") while its float index keeps serving;
  `store recover` fills it at once. Then the float rows are dropped. The file does not shrink: the freed pages (about
  1 GB on a store of 440,000 message vectors) are reused by later writes. Older builds that open the store neither
  search nor fill the int8 index and scan instead; their writes keep it in step, and after their `store recover` or
  model drop the next newer open builds it again.
