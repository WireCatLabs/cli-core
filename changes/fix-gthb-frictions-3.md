### Added

- **The `api` group's `limits.keptFields`: an operation can keep a field the others remove.** By operation id, a
  removed field these answers keep because there it means something else: GitHub's event `payload` says what happened
  (the pull request, the ref, the commits before and after a push), while a deployment's holds whatever the deployer
  sent. The other removed fields still leave from inside it, a `patch` included.
- **`limits.mostResults`: `--all` stops where the service stops serving.** By operation id, the most results the
  service gives of a list however many match (GitHub's search: 1,000). `--all` stops there with `has_more: true` and a
  `missing` entry that says how many match, instead of asking for the next page and failing with the results read so
  far lost.
- **`serviceApiCommand`'s `gaps`: a CLI adds what a read may lack to its `missing`.** Called with the command and the
  operation once the answer is in, as gthb says that a fine-grained token's search covers only the repositories it
  was granted.

### Fixed

- **A removed api field is named where it was.** `missing` says `files.patch` or `commit.verification.payload`, not
  `patch` or `payload`, so a commit's signature text no longer reads as a removed event payload. `withoutFields` also
  answers the paths as `at`.
- **`doctor` says why `profiles` is empty while a profile is signed in.** It lists the config file's profiles and reads
  no keyring, by design; when it lists none, a note names `<tool> session list` for the signed-in ones.
- **`issues assign` says that it changes nothing in the tracker.** Its help said only "make an issue the owner's task",
  which read like a write once a tracker CLI could also assign on the service.
- **A documents CLI whose own commands choose its folders (`sourceFolders`) mounts no `folders list`** beside its own
  list of them (gthb's `repos list`), unless it adds its own `folders browse`. The two listed one thing in two shapes,
  and the shared one's ids worked nowhere else (cli-core#3624).
