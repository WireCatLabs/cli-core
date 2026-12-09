### Fixed

- **Saving one model's vectors no longer rewrites every other model's index rows (store version 91).** Each indexed
  embedding model has a trigger that keeps its index in step with the stored vectors. A saved vector started all of
  them, and each one deleted and wrote again its own row for the same text. A store with vectors of several models
  (after a change of the default model, for example) paid that for every model on every save, under the write lock.
  A changed vector now names its model, and only that model's index redoes its row. A change to a chunk, a message,
  an attachment, a conversation or a chat still reaches every model's index. Older builds keep working on the
  migrated store: an index they make sees every change, as before.
