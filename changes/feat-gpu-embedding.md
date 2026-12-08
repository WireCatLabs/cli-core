### Added

- **`embeddinggemma-gpu`: EmbeddingGemma on the GPU through llama.cpp, 3-5x faster where a GPU answers.** An
  8-bit GGUF file that llama.cpp runs through Vulkan or Metal; its prebuilt build installs as an engine on first use
  (about 90 MB, no CUDA, nothing compiled). On a Radeon 890M, 40 chunks of 1,200 characters a second against 8 for
  `embeddinggemma` on 6 CPU threads, and 57 short passages against 20, with vectors closer to the full-precision model (cosine 0.9997 against 0.966) and as many
  key records found. With no usable GPU it runs on the CPU from the same file, never on ONNX, so a store never mixes
  the two. It is opt-in with `models set embeddinggemma-gpu`: its vectors are kept under their own key, and a store
  is searched by meaning again once the syncs have embedded it. Measured on synthetic data: cli-testing
  `performance/search/embedding-speed`.
