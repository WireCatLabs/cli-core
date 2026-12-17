### Added

- **A CLI's setup can install the skill for Hermes.** `installAgentSkill` installs the skill for any setup answer:
  `codex`, `cursor` and `gemini` write `~/.agents/skills`, `claude` writes `~/.claude/skills`, `all` writes both, and
  `hermes` writes `~/.agents/skills` and lists it in Hermes's `skills.external_dirs` (or copies it into
  `$HERMES_HOME/skills`), as `skill install --for hermes` does. Hermes reads only its own folder unless told otherwise,
  so `codex` never reached it. With Hermes not installed, `hermes` writes nothing and answers why in `skipped`, so a
  setup does not fail after its sign-in. A CLI offers `hermes` by asking with `askSetupAgent` and `SETUP_AGENTS`
  (type `SetupAgent`), giving the same list to its `--agent` choices, and installing through `installAgentSkill`.
  `AGENTS` and `agentFor` stay without `hermes`, so a CLI that maps the answers to folders by hand never sends `hermes`
  where Hermes does not look.

### Fixed

- **The setup questions say how to answer them.** The agent question now says what a skill is (the instructions the
  agent reads to use the tool) and which folder each answer writes, so one answer covering Codex, Cursor and Gemini no
  longer reads like a limit; `askSetupAgent` names the CLI's `command` in it (`agentFor` says "this tool"). The
  language question says that several numbers are separated by commas or spaces and that Enter keeps the ticked ones;
  the tools question says the same. Found on a fresh Ubuntu server, where `1,2` was a guess.
