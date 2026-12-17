### Fixed

- **`search all` no longer reads every document body to find a newer copy of a titled document.** For each of the
  page's first 20 hits that is a document with a title of 3 or more words, `later` looked for the newest document
  under the same title by reading every document written since. That read walked each document's whole body, 20
  times a page: 0.44 s warm and 0.6 s cold on 1,534 documents, 7.5 s warm and 8.3 s cold at 46,000. Titles are now
  read once a search, without the bodies, and only the documents under the hit's title are opened: 6 ms warm and
  75 ms cold, 0.19 s and 2.1 s at 46,000. The answers are the same on all 1,534 titled documents of a real store.
