### Changed — experimental

- **`search all` says there is more only when more records hold the words.** Search by meaning ranks every record,
  so `has_more` was true on nearly every search and `# more: raise --limit` followed every page. A hit found by
  meaning alone past the page no longer counts; a hit found by words or title does. `nextOffset` follows it.

### Fixed

- **A note or document hit shows a line of its text,** not `---` from its front matter or the `# heading` its title
  already shows.
- **A compact row says each value once.** A sender who is the chat's title (a direct chat) is left out, and text
  that opens with the row's title (a mail's subject) starts after it.
