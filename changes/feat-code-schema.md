### Added

- **The code domain's tables in the store (store version 83).** A provider-neutral place for what a code host holds:
  repositories, identities, refs and their heads, revisions with their parents and files, changes (pull requests,
  merge requests, Gerrit changes) with their files, revisions, reviews and comments, releases, relations and the
  sync's queue, each `code_*` table with the indexes [CODE.md](../docs/dev/CODE.md) plans per question, six word
  indexes and two title trigram indexes. File contents and diffs are never stored. Additive: older builds keep
  opening the store. Purging an account removes its code rows too, and `store recover` fills the code word indexes
  again. Nothing writes these tables yet. The first read-only command on a store at version 81 or 82 migrates it to
  83 once, as any version that adds tables does.
