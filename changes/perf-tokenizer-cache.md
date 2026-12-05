### Fixed

- **A search by meaning no longer rebuilds the model's tokenizer on every call.** Every command that embeds or
  searches by meaning parsed the model's `tokenizer.json` and built its tables again: for embeddinggemma (20 MB, 262k
  tokens, 515k merges) that alone took about 1.7 s. The first load now writes `tokenizer.cache.v8` (about 24 MB)
  beside the model's files, and later loads read it in about 0.15 s. On a benchmark store, `search all` went from
  about 4.3 s to 3.45 s (median of four calls each, the same hits in the same order). The cache is checked against
  the model's files, the tokenizer engine and Node's V8, and a test sentence must encode the same as before, or it is
  rebuilt. A model folder that cannot be written to loads as before.
