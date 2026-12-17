### Added

- **`writesOnlyUnderOwnKey`** (experimental) marks a command whose only changes of the service are sends judged one
  by one under a key of their own, so a `readonly` level lets it run. A CLI with a serve of its own (max-cli's) marks
  it, as cli-core's `serve` is.

### Fixed

- **`serve` runs with WireCat writes off.** After `setup` was answered "no" to changes (`writes.all off`), or with
  `writes off` for one tool, `serve` exited 5 with `permission.ceiling` on `messages`, so a server set up read-only
  never kept new messages, while `messages sync` did. serve only listens and keeps what arrives on this computer, so a
  `readonly` level now lets it run, the owner's switch included. An automatic reply is still sent only while
  `replies.send` is `allow`, so the switch keeps stopping every one, and `deny messages` still stops serve.
