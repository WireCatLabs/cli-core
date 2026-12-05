### Added

- **Synced pull requests can be found.** `store.code.find` searches changes (title and body), their reviews and
  comments, and releases by their words, matched as the tracker matches them, each kind ranked by its own index and
  the lists merged by rank. `search all` gets a `code` lane (`--only code`, hit kinds `change`, `review`,
  `code_comment` and `release`, titled `org/app#431 <title>`), and github's provider entry holds the `code` kind, so
  `wcat search all --source github` finds a pull request by a word of its title, a review or a comment. Words only for
  now: the lane says so in `code.meaningSkipped`
  ([CODE.md](../docs/dev/CODE.md#implementation-notes-search-by-words)).
- **`code:` refs.** `code:<provider>/<account>/<kind>/<repository>/<id>` names a change, a review, a comment (by its
  kind: `line-comment`, `conversation-comment`), a release or a repository (four parts); refs summarise from the store.
  github's entry opens them with `gthb <profile> pulls show`.
- **`addCodeCommands`** (`@experimental`) mounts a code host's read commands under its own word for a change:
  `<pulls> search <words…>` and `<pulls> show <owner/name#n | code: ref>`, the change with its reviews and comments
  as last synced. `open` takes the `TrackerRun` the CLI already has.

### Changed — may break callers

- **`KINDS`, `Reference` and `search all`'s resources gain `code`.** A `Record<Kind, …>`, a `Record<SearchedResource,
  …>` or an exhaustive `switch` on `Reference["type"]` needs a `code` entry to compile (cli-template's interview kit
  has one). A CLI that pins its reviewed `search all` choices sees `code` among them and reviews it once.
