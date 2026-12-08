### Fixed

- **`models list` no longer calls the default model a GPU-only choice.** `embeddinggemma-gpu` said it was for
  computers with a GPU and slower on the CPU alone. It is the default now, and on the CPU it is about as fast as the
  4-bit file.
