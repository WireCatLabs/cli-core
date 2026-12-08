### Fixed

- **EmbeddingGemma embeds texts of one token count together, 1.2-1.7x faster, with the same vectors.** Local
  embedding ran one text per ONNX Runtime call. Now texts with the same number of tokens go into one call, without
  padding, so each vector matches the one a call of its own gives (lowest cosine 0.99999), and stores embedded before
  stay valid. Conversations and message vectors hand the model 128 texts a batch instead of 8, so more of them share
  a token count; the MCP server's shared model keeps 8, so a search does not wait behind a long batch. e5-small and
  the other 8-bit models still run one text a call: their files quantize a call's texts together, which moves the
  vectors. Measured on synthetic passages: cli-testing `performance/search/embedding-speed`.
