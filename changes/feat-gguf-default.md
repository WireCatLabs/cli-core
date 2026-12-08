### Changed

- **`embeddinggemma-gpu` is the default text model, and a store moves to it a part per sync.** Checked on Linux x64
  and arm64, macOS arm64 and Windows x64, under Node and Bun: the vectors match across systems (cosine 0.9997 or
  more). First use downloads the model (334 MB) and llama.cpp (46-89 MB by system), with a progress line every few
  seconds. A machine without it keeps its earlier default until it is downloaded. Then the syncs embed with it within
  their own limits. Search by meaning reads the earlier model's vectors until the new model has as many, then moves
  at once. The next sync with nothing left to embed drops the old vectors and their index in one transaction. A model
  chosen with `models set` never moves. `meaningMove` gives the move's progress for `status` and `doctor`. On 45
  synthetic questions, a question embedded with either file finds as many records among the other's vectors (40-41
  of 45 in the top 10), so recall holds during the move (cli-testing `performance/search/embedding-speed`).
