### Fixed

- **Mentions are linked again on Node 22.16.** Finding who wrote in a chat, which links a mention to a person, bound
  the chat with a numbered `?1`, which node:sqlite before Node 22.23 refuses ("column index out of range"), so a
  messenger sync that drained mentions failed on the oldest supported Node since 3.16.4. It binds a plain `?` now, and
  a test fails when a store query in `src/store/sqlite` uses a numbered `?N`
  ([#3844](https://github.com/WireCatLabs/cli-core/issues/3844)).
