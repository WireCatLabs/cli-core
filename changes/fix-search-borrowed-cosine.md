### Fixed

- **A hit only words found no longer jumps above a better hit of its own source.** Such a hit takes the cosine of the
  hit above it in its source, plus the small gain for holding every word. So a document matched by a stem alone
  (`instalment` for `installer`) stood above the document both words and meaning found, the version that answered.
  Now it never passes a hit its source ranked above it that words found too. Over hits only meaning found it still
  gains, so an exact phrase from a meeting transcript keeps its place on the first page.
