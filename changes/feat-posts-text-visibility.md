### Added

- **`posts create` takes the text inline with `--text <text>`.** Every content CLI gets it, the draft-first ones
  (wordpress-cli) and a channel that publishes on create (lnkd), and a draft-first `posts update` takes it too.
  `--text-file <path|->` stays. Give one of the two: both are refused with `validation_error` (`content.text-twice`)
  before anything is opened or sent, in `--dry-run` too. A post with neither is refused as before when it would be
  empty (`content.empty`): a draft still may have only a title, and a channel post only a link or a file.
- **A channel that publishes on create can require `--visibility` (`visibilityRequired: true`).** Its `posts create`
  then has no default visibility: a create without `--visibility` is refused with `validation_error`
  (`content.visibility`), and `details.values` lists the choices. A channel that does not set it keeps the first value
  as its default. `--dry-run` shows the visibility the post would get in `plan.changes`, and refuses what the run
  would refuse. `contentPublishContract` takes the channel's `publishing` and publishes at each visibility it declares
  ([content](../docs/dev/CONTENT.md#a-channel-that-publishes-on-create)).
