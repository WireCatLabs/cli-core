### Changed — may break callers

- **A mail `search messages` no longer writes the server's finds to the store** (owner's ruling, 2026-11-29;
  [wirecat#928](https://github.com/WireCatLabs/wirecat/issues/928)). The mail the store already holds is decided by
  the strict query over the store, as before. The new finds go into a scratch store, the same strict query decides
  them there, and the scratch store is deleted before the answer. They come first on the page with `found_in:
  "server"` and `ingested: false`, without a `score` or people `ref`s, and the terminal marks each one "on the mail
  server, not stored". A `mail.sync` next step (`sync --query <query>`, safe to run unasked as any sync is, WC-CMD-17)
  stores them. The command already declared itself a read; now it is one. `searchMailServer` takes a fifth argument,
  the strict query to run over the scratch store, and returns `unstored`. The new `syncMailServer` does what the
  search did: it stores the finds, tags them by the owner's rules and stores a big find partially, and leaves the
  sync's position alone. `MailServerAccess.readOnly` is gone. `<PREFIX>_READ_ONLY` refused the server search only
  because the search wrote ([query language](../docs/search/query-language.md#почта)).
