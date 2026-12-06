### Added

- **`issues list` takes `is:open`, `is:closed` and time windows, and the tracker's own words for its containers.**
  `created`, `updated` and `closed` take a day, a range or `7d` (`'updated>=7d'`), and `is:open` and `is:closed` read
  the state's type, as GitHub's search box does. A tracker that calls its teams repositories passes
  `words.team.field: "repo"` and an example value: the list then takes `repo:` (and `team:` still), its help shows
  that example, and a refusal names `repo:`. `--state`, `--label`, `--assignee`, `--since` and `--search` are refused
  with the query term that does the same, rather than "unknown option"
  ([github-cli#20](https://github.com/WireCatLabs/github-cli/issues/20)).
- **Issue rows name the creator and the labels** (`creator_name`, `labels_names`) beside their ids, and a comment
  names its issue's key (`issue_key`) beside the tracker's id
  ([github-cli#24](https://github.com/WireCatLabs/github-cli/issues/24)).

### Fixed

- **An issue is found by what people type for it.** `806` or `#806` finds the one issue numbered so in the copy,
  `app#806` the one in the container named `app`, and the issue's web address finds the issue. Several matches are
  refused with each key. A reference to one of the copy's pull requests says so and names the command that shows it
  (`changes` on `addTrackerCommands`), and one to a container the copy does not hold lists those it does, instead of
  "run sync" ([github-cli#22](https://github.com/WireCatLabs/github-cli/issues/22)).
- **A next page's command reads the same words again.** A step's variadic argument was joined into one quoted word:
  `issues search "help,subcommand" --page 2` found nothing. Each word now keeps its place
  ([github-cli#23](https://github.com/WireCatLabs/github-cli/issues/23)).
- **`--compact` draws a tracker's issues and search hits by their key and state name**, and a comment hit by its
  issue's key, with the hit's text once; `--brief` leaves the descriptions and bodies out of `issues list` and
  `issues search` ([github-cli#23](https://github.com/WireCatLabs/github-cli/issues/23)).
- **An `api` answer refuses a `--json` field none of its rows has**, naming the fields it has, and the path of a
  list the answer wraps its rows in (`--json=workflow_runs.conclusion`), instead of printing `{}` as complete. A field
  the CLI's limits removed is still named under `missing` only
  ([github-cli#21](https://github.com/WireCatLabs/github-cli/issues/21),
  [github-cli#39](https://github.com/WireCatLabs/github-cli/issues/39)).
- **The `pulls list` example quotes `'merged>=7d'`**, which bash and zsh read as a redirection when unquoted
  ([#3788](https://github.com/WireCatLabs/cli-core/issues/3788)).
