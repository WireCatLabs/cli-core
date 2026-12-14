### Added

- **`search all` reranks its first 50 messages when the reranker model is on disk.** The mMARCO cross-encoder that
  `search messages --discover` already uses reads the question with each of the first message hits, and the merge
  across messages, notes, mail and events keeps its order: each message gets back the lane's similarity scores in
  the reranked order. On 19 real questions where it changed the page, an agent's answer was right by both judges in
  35 of 38 sessions with it and in 14 of 21 without, with a fifth less input
  ([cli-testing #561](https://github.com/WireCatLabs/cli-testing/pull/561)). It costs about 1.4 s on a one-shot call
  (the model loads) and about 0.6 s in an MCP server, which keeps the model loaded between searches. `--no-rerank`
  turns it off for one search, `search_reranker: off` in the config file for good. The model is not part of `setup`:
  `<tool> models download mmarco` fetches it (118 MB). While it is missing, or fails to load, the order stays as before
  and stderr says `messages not reranked: …` with the download command; the search never fails for it and reads no
  deeper than without it. A caller of `searchAll` that passes no reranker lane gets the default model, as wcat does;
  `null` keeps the order, as the calendar and CRM CLIs' `search all` now passes.
