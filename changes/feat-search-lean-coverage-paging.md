### Changed — may break callers

- **`search all` names only the coverage that can change its answer.** Beside hits, a `missing` coverage entry is
  given only for an account the hits come from, or one `--source` named, whose held period misses the period asked.
  An account that was never synced is named only when `--source` asks for it, and the archive summary no longer stands
  alone beside hits. On an empty answer every account that holds something is still named, so empty hits never read
  as proof. On the owner's store this took about 13 lines off every dated query. `HeldPeriods.sources` lists only the
  accounts kept; `meta.accounts` still names every account searched.
- **A chat synced in part no longer reads as the whole account starting late.** An account whose oldest message is
  before the period asked, but with some chats held only from later, gets the new gap `part` ("chats synced in part
  only from …: some of them may miss the start of the period asked"), not `before`. The old line said the period asked
  starts before what the account holds while it held years before it.
