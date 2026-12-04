### Fixed

- **A recording rule that sends tasks or a comment to a CRM whose CLI cannot make them is refused when it is saved.**
  It was saved, and each such write failed only when it was sent. `recordings rules create`, `update` and `import` ask
  the installed CLI which kinds its `activities create` takes (`commands info activities create`). One that leaves out
  `task` or `comment` gets the problem at `deliver.<n>.tasks` or `deliver.<n>.comment`, with the fix: take the field
  out of the rule, or install a version of that CLI that takes it. A CLI that is not installed or does not answer is
  not checked here; the send names it. `rules update --field` checks the rule again too, so an older rule that sends
  tasks to such a CLI takes the change once its `tasks` is removed. amo-cli takes tasks from 0.8.4.
- **[docs/recordings.md](../docs/recordings.md) describes sending as it works,** no longer as "the next release", and
  says a task goes on the deal when the rule names `contact+deal` and the contact has one open deal.
