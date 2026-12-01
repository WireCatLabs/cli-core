### Added

- **`store.code`, the code domain's store area.** `save` upserts a page of any code stream: a field a read leaves out
  keeps its stored value, `null` clears it, and a key no domain type holds (a provider's raw `node_id`) is refused with
  `code.unknown-field`. It resolves parents, ref heads, comment parents and relations to stored rows, and queues a
  changed change's read and a revision's files. `savePart` and `saveFiles` save a queued task's pages and keep the old
  list until the last page; `nextQueued` reads changes first and files newest first, gives a task up after 3 failures
  and starts a change over at most 3 times. `markListed` and `sweepUnlisted` run a deletion pass scoped to one
  repository, dry run too, and comments one kind at a time. Lookups take an id, `org/app` or a name alone, a revision
  prefix, and a change's `#n` or provider id. New reasons: `code.unknown-field`, `code.repository-required`,
  `code.reference`, `code.ambiguous`, `code.queue`. All `@experimental` ([CODE.md](../docs/dev/CODE.md#implementation-notes-store-writer-and-reads)).
