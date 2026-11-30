### Added

- **`search all` says which period each messenger and mail account holds, and how to fill a gap**
  ([query language](../docs/search/query-language.md#машинный-контракт-и-охват)). It says so only when it changes the
  answer: the query's `date:` is outside what an account holds, or the page is empty. Then `missing` has one
  `{ field: "coverage", why }` entry for every messenger and mail account read. Each entry gives the oldest and newest
  message held, and for a messenger the date from which every chat synced only in part is held. On a gap, `why` names
  the sync that fills it, in the account's own tool: `mail <profile> sync --query '<query>'` or `--since-time <day>`,
  `tg <profile> messages sync <chat> --since-time <day>` or `--all --since-time <day>`. A profile is named only when
  exactly one is on the account; otherwise `<profile>` stays. A period named in words ("in March 2024") counts only
  when words find nothing, and only as "before what is held". The period comes off the time indexes, a few index
  reads per chat; `--quick` never pays for it. The terminal prints the same sentences as notes. The library gives the
  data as `SearchAllFound.periods` (`HeldPeriods`, `HeldSource`), with `heldPeriodLines`, `periodGaps` (the `missing`
  entries for wcat's own `search all`) and `SyncStore.heldPeriod`.

### Fixed

- **`search all` no longer adds the archive's coverage line to every answer.** "searched N messages in M chats — K
  never fetched" and `meta.complete: false` came with every search of a store with chats never fetched, and in the
  stale-facts pilot they sent agents into extra calls. The line now joins the first messenger's period entry, only in
  the two cases above.
