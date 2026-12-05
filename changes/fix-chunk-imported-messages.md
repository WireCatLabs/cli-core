### Fixed

- **Messages imported as records get vectors.** A WhatsApp chat, SMS or LinkedIn messages imported under an
  import-only provider (`import`, `phone`, `linkedin`) were never chunked, because only a messenger CLI's
  `embeddings refresh` chunks messages and none syncs those accounts, so they were found by words only.
  `embedImportedMessages(store, options)` chunks and embeds them as the refresh does (same passage and hash, so neither
  re-embeds the other's work) and answers `{ model, embedded, left }` as `embedEvents` does; wcat's sync calls it.
