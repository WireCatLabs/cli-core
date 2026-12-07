### Fixed

- **Local embedding runs texts of one token count together, about 1.3x faster, with the same vectors.** It ran one
  text per ONNX Runtime call. Now texts with the same number of tokens go into one call, without padding, so each
  vector matches the one a call of its own gives (lowest cosine 0.99999 on EmbeddingGemma), and stores embedded
  before stay valid. Conversations and message vectors hand the model 128 texts a batch instead of 8, so more of them
  share a token count. Measured on synthetic passages: cli-testing `performance/search/embedding-speed`.
