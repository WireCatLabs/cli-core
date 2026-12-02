### Changed — may break callers

- **`validateSkill` caps the file's size when no `maxBytes` is given.** SKILL.md (or content with no `file`) may weigh
  6,144 bytes and any other file 12,288 (`SKILL_BYTES`, `REFERENCE_BYTES`), the WireCat skill standard: an agent
  carries SKILL.md in every later turn. A CLI whose `check:agent-docs` passes no `maxBytes` now fails on a bigger
  skill: move what only some tasks need into `references/`, or pass `maxBytes` until it does. `maxDescription`
  (opt-in) limits the description's characters too.
- **A search answer with more hits and no next page says `# more: change the words`**, not `raise --limit`, so the
  hint agrees with the skills: a wider limit only pays for more of the same hits.
- **The first screen points agents to the skill first and drops the 17-line "Works with" block.**
  "For agents: `<cli> skill show`" now sits right under the usage: in the benchmark, agents that read `--help`
  before the skill went to the whole `commands` list instead. The tools list is replaced by one `wcat search all`
  line and `wcat --help`; wcat's own screen names the tools in one wrapped line. tg's screen goes from 3,355 to
  about 1,540 bytes ([reference](../docs/REFERENCE.md)).
- **`<cli> commands` over 8,192 bytes prints an index of its groups**, one line each with its command count, and
  `<cli> commands <group>` the same for a big group's sub-groups. tg's list goes from 69 KB to about 3.7 KB.
- **A group's `--help` over 4,096 bytes or 80 lines lists its sub-groups, not every command.** A flat generated
  `api` group prints its count and where the list is: `linear api --help` goes from 64 KB to about 320 bytes.
- **The follow-ups skill is 3.5 KB, with the detail in two parts** that `<cli> skill show follow-ups-agenda` and
  `<cli> skill show follow-ups-tasks` print. It sends searches to `wcat search all` first.

### Added

- **`commands --json` says how big each command's `--help` is**: `help_bytes` and `help_lines`, as a piped
  `--help` prints it, with the text a tool adds by hand. cli-base's `help-command-size` lint reads them when present
  ([reference](../docs/REFERENCE.md)).
