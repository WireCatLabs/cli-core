### Added

- **`searchMemoriesQuery` and `embedMemories`**: memories are searched as every other source is. The query language's
  words, word starts, forms, near spellings, `"phrases"`, `OR`, `-word` and `word*` rank by bm25 in the tiers every
  search uses; a question finds the memories holding some of its content words; outside `--quick` and `--exact`,
  memories with vectors are found by meaning too, merged with the words by reciprocal rank. `store.memories.find` takes
  a parsed query, and `chunksToEmbed`, `chunksLeft`, `embedded` and `nearest` give the meaning half its vectors.
  `withoutFrontMatter` gives a note's text without its YAML front matter, for an excerpt.

### Fixed

- **A question finds memories.** `store.memories.search` held a memory only when it had every word, ranked by tier
  and id alone: "Where do I buy my coffee beans these days?" found none. It now ranks by bm25 over the memory
  corpus, and `search all`'s memories lane reads `OR`, `-word`, `"phrases"`, a question and meaning, which it dropped.
  The [parity table](../docs/search/query-language.md#одинаково-во-всех-поисках) has a question column, checked by
  `search-parity.test.ts` for every source.
- **Excerpts skip a note's front matter everywhere.** A cited note's excerpt in a memory's or fact's sources, project
  gathering items and passages, meeting preparation items and a task's note preview showed the `---` block (date,
  author). `search notes` also skips one closed by `...` or after a byte order mark, and shows no `---` for a note of
  front matter alone.
