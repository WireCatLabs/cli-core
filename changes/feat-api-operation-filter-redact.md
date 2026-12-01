### Added

- **A CLI declares what its `api` group offers and which answer fields it never shows.** `limits` beside the
  manifest keeps only some effects (`["read"]`), leaves out operations whose path holds a word (`contents`,
  `git/blobs`), and removes named fields from every answer at any depth (`patch`, `config.secret`) in the CLI and in
  MCP, in every output format and on every page of `--all`; `missing` names each field removed, never its value. See
  [Limits of the generated api group](../docs/REFERENCE.md#limits-of-the-generated-api-group).
