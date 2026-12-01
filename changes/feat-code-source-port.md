### Added

- **The code domain's source port and its contract kit.** `CodeSource` is what a code host adapter (gthb) implements:
  streams read by `changes` per repository, revisions walked from ref heads, a change's parts read in full, `ids` for
  deletions, and a context that takes `gap` and `truncated`. `fakeCodeSource` is a strict in-memory host, and
  `codeSourceContract` checks an adapter: domain shapes, every held row, cursors, clock skew, deletions, capped parts,
  refused parts that leave the list absent and never `[]`, refused repositories, the budget, and no `patch`,
  `diff_hunk` or contents at any depth. `withoutForbiddenCodeFields` drops them from an answer. All `@experimental`,
  from `@wirecat/cli-core` and `/testing` ([CODE.md](../docs/dev/CODE.md#implementation-notes-port-and-kit)).
