### Added

- **`syncCode`, the code domain's sync engine.** It syncs one code host account through a `CodeSource`: repositories,
  refs and changes by cursor, then a queue across every repository (a change's files, revisions, reviews and comments
  page by page, reviews of open changes read again every 6 hours, walks down from new heads to the `since` floor), then
  reviews, comments, releases and relations, and file lists last. A budget stop saves where it is, and a run of one
  request still finishes over later runs. Deletion passes mark rows the host no longer lists, never a repository: an
  unlisted repository becomes `inaccessible`. Once a repository's backfill is done, `store.code.finishRound` writes
  generations (corrected commit dates) and marks a force-push's dropped revisions unreachable. New `store.code` methods:
  `saveWalk`, `walkGone`, `floor`, `finishRound`, `removeChange`, `queueReviews`, `rescanQueue`, `queueCounts`,
  `unlisted`, `markGone`, `ref`, `changeParts`. An id pass of the shared rounds keeps its last page, so a pass whose
  end stopped goes on without listing again. `@wirecat/cli-core/testing` adds `codeSyncContract`, and `fakeCodeSource` adds the
  faults `review`, `gc`, `removeDuring`, `forcePush` and `deleteRef`. All `@experimental`
  ([CODE.md](../docs/dev/CODE.md#implementation-notes-sync-engine)).
