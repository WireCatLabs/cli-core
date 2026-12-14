### Added

- **`search all` reranks its first 50 messages when the reranker model is on disk.** The mMARCO cross-encoder that
  `search messages --discover` already uses reads the question with each of the first message hits, and the merge
  across messages, notes, mail and events keeps its order: each message gets back the lane's similarity scores in
  the reranked order. On 19 real questions where it changed the page, an agent's answer was right by both judges in
  35 of 38 sessions with it and in 14 of 21 without, with a fifth less input
  ([cli-testing #561](https://github.com/WireCatLabs/cli-testing/pull/561)). The model loads in its own process when
  the search starts and scores while mail, notes and events are searched, so a one-shot call takes about 0.2 s
  longer (about 0.45 s with two searches at once) instead of 1.6-2.1 s. `--no-rerank` turns it off for one search,
  `search_reranker: off` in the config file for good. While the model is missing, or fails to load or score, the
  order stays as before and stderr says `messages not reranked: …` with the download command; the search never fails
  for it and reads no deeper than without it. A search that reads no messages loads no reranker. A caller of
  `searchAll` that passes no reranker lane gets the default model, as wcat does; `null` keeps the order, as the
  calendar and CRM CLIs' `search all` now passes.
- **`models download <embedding model>` also fetches the reranker** (`mmarco`, 136 MB), so `search all` reorders
  its messages from the first search. No `setup` fetches the embedding model; this is the command the guides send
  the user to. In the messenger CLIs it fetches the model `search_reranker` names, and none when it is `off`. A
  failed reranker download keeps the embedding model and says how to fetch it again.

### Fixed

- **`models download mmarco` works in a text-only tool's shared `models` command (wcat).** It took the id for a
  speech model and refused it, while `search all` named that command when the reranker was missing.
