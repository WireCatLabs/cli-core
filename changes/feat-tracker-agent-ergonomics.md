### Added

- **Tracker CLIs: more to find by.** `issues list` takes `due:` (a day, a range or `none`), `type:open` and
  `milestone:`. A project,
  milestone or person is also found by a handle or a part of the name only one row has. `projects list node` finds by a
  word, and `issues comments list ENG-12` lists one issue's comments.
- **Tracker CLIs: more to write.** `issues create` and `update` take `--due` and `--milestone`, `update` takes
  `--add-label` and `--remove-label`, and `milestones create` makes a milestone, where the tracker has them.
- **Tracker reads say how old the copy is**: `meta.as_of` and `meta.stale`, with a line on stderr after 15 minutes.

### Changed — may break callers

- **A tracker write's `--dry-run` finds what it names.** A wrong id or name is now an error there, where it used to
  pass. `plan` shows each field before and after, and `refused_by` names a permission that would refuse the write.
- **`TRACKER_KINDS` has `milestone`** and `TRACKER_WRITES` too: a record keyed by every kind needs the new one.

### Fixed

- **A raw `api` write can keep the tracker's rules**, for a CLI that passes `references`. It takes names for ids, checks `issues.assign-others` as
  `issues update` does, and its answer reaches the copy, so the next read shows it.
- **An issue row always has `assignee_name`**, `null` when nobody has it, and now `identifier`, `team_key`,
  `project_name` and `milestone_name` too. A comment has `author_name`.
- **`users`, `teams`, `states` and `labels list` show up to 500 rows** instead of 50, and a cut list says so on stderr.
- **A new field reaches the rows already copied**: a tracker's next `sync` lists a kind once more when the CLI reads more
  of it than before. The first sync after this release is therefore a long one, and may need a second run.
