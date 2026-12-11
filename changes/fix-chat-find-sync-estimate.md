### Fixed

- **`chats list <word>` finds a chat by its title in one call.** A bare word means `title:`, and a query online is
  answered from the local store instead of refused with `query.unsupported-field`: the messenger filters nothing, so
  `--offline` is no longer needed. The answer says how old the stored chat list is in `meta.as_of` and `meta.stale`, and
  on stderr names `chats list --all` to refresh it ([query language](../docs/search/query-language.md)).

### Added

- **`messages sync --dry-run` prices `--all`, `--since-time` and `--last`.** It sums every stored chat `--all` would
  read, lists the ten biggest, and names what the run leaves out: groups above `history_group_members_max`, chats
  read only to the history window's start, muted chats, and chats with nothing stored to price by. Still from the
  store alone, no request: what is not held is priced at the chat's recent pace, and each chat's `basis` says how
  (`held`, `quiet`, `rate`, `unpriced`).
