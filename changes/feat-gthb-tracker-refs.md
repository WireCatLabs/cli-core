### Added

- **`tracker:` is a kind of reference.** `tracker:<provider>/<account>/<kind>/<id>`, the ref `search all` and
  `issues search` print for an issue, a project or a comment, now parses (`parseReference`, `REF_KINDS`), is
  summarised by `store.refs.summaries`, belongs to its account for group locks, and opens with `issues show` from the
  seeded `linear` and `github` entries (`opens`)
  ([TRACKER.md](../docs/dev/TRACKER.md#commands)).
- **`github` is a seeded provider.** gthb's entry (command `gthb`, alias `gthb`, kinds tracker and documents,
  `globalItemIds`), known before gthb has written one, as `linear` is.
- **The documents commands mount without `folders add|remove`.** `documentLibrary` and `documentLibraryCommands` take
  `sourceFolders: true` for a CLI whose own command chooses the folders (gthb's `repos add`); it keeps the choice with
  `documentProfile(…).saveFolders`, and `words.text.addFolder` names that command in hints
  ([DOCUMENTS.md](../docs/dev/DOCUMENTS.md)). The contract kit's fixture takes `sourceFolders` too.

### Fixed

- **A tracker ref printed by `search all` opens the issue.** `issues show`, `issues assign`, `issues update` and
  `issues comments create` take the `tracker:` ref as well as a key or an id; a comment's ref names its issue, and a
  folded hit's ref from another sign-in works for a provider with `globalItemIds`. Before, they answered "no issue … in
  the copy". This fixes linear-cli once it takes this release. A key is matched whole in any letter case, so
  GitHub-shaped keys (`owner/repo#12`) work beside Linear's `ENG-12`.
