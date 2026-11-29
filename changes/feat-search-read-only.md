### Fixed

- **A mail `search messages` no longer writes the server's finds to the store** (owner's ruling, 2026-11-29;
  [wirecat#928](https://github.com/WireCatLabs/wirecat/issues/928)). It declared itself a read and stored what the mail
  server found. The mail the store already holds is decided by the strict query over the store, as before. The new
  finds go into a scratch store, the same strict query decides them there, and the scratch store is deleted before the
  answer. They come first on the page with `found_in: "server"` and `ingested: false`, without a `score` or people
  `ref`s, and the terminal marks each one "on the mail server, not stored". A `mail.sync` next step
  (`sync --query <query>`) stores them. `<PREFIX>_READ_ONLY` no longer turns the server search off, since it writes
  nothing; `MailServerAccess.readOnly` is ignored ([query language](../docs/search/query-language.md#почта)).

### Added

- **`syncMailServer` stores what the mail server's search finds**, for a host's `sync --query`: what the search did
  before. It tags the finds by the owner's rules, stores a big find from its first bytes for the next sync to read
  whole, and leaves the sync's position alone. `searchMailServer` takes an optional fifth argument, the strict query
  to run over the scratch store, and returns `unstored`; a message hit has `ingested`.
