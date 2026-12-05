### Added

- **Posts and pages are found by meaning.** A content post's title and text are cut into chunks when they are saved
  (`chunkable_type` `content_post`), and `embedContent(store, options)` embeds them with the chosen local text model,
  as `embedTracker` does for issues, for wcat's sync to call (its next release does). `posts search` and the posts of `search all` then fuse the
  posts found by words with the posts nearest in meaning, and each hit says `found_by`. `posts search` takes
  `--exact` for words only (a page past the first 500 posts is words only too), and says in `missing` when meaning was not searched and that `wcat sync` builds the
  vectors; `search all` says it in `posts.meaningSkipped`. See [CONTENT.md](../docs/dev/CONTENT.md#posts-by-meaning).
- **A channel that publishes on create has `posts search`.** LinkedIn and other such channels searched their copy
  only through `search all`. `posts search` now reads it as it does for WordPress.

### Fixed

- **An import-only provider's CLI no longer names a command it does not have.** When messages of LinkedIn, phone or
  import accounts have no vectors, the search said to run `<cli> conversations rebuild` (or `<cli> models download`),
  which those CLIs do not mount. It now names `wcat models download <model>` and `wcat sync`, and adds no next step
  of the CLI's own.
