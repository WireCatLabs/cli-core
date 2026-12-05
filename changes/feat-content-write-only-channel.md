### Added

- **A content channel that publishes on create, for LinkedIn and other social accounts with no draft and no read.**
  `addContentCommands({ publishes: { visibility, attachments } })` mounts `posts list|show` from the copy, `posts
  create` (text, and one `--link` with `--title`, `--photo` with `--photo-alt`, or `--video`, at a `--visibility` of
  the channel's own) and `posts delete --allow-delete` over a `ContentPublisher`, with no `sync` and no post write
  on MCP. `posts update`, `posts publish`, `posts unpublish` and `posts create --at-time` refuse with
  `content.write-unsupported` and say what to do instead. A create checks `posts.create` and `posts.publish`
  (`contentAlsoChecks(path, { publishesOnCreate: true })`), shows what goes out above its question, uploads its file
  in `prepare` before the create, and is sent once: a timeout, a dropped connection or a 5xx is `outcome_unknown`,
  never resent. `writesOverMcp: false` takes the draft-first writes off MCP too. `contentPublishContract` and
  `fakeContentPublisher` prove an adapter. See
  [CONTENT.md](../docs/dev/CONTENT.md#a-channel-that-publishes-on-create).
- **`ContentDraft` takes `link`, `media` and `visibility`, and `ContentPost` keeps `visibility`.** A draft-first
  writer is refused them with `content.write-unsupported` rather than dropping them.

### Changed — may break callers

- **A write refuses `<PREFIX>_TOKEN` when the computer has several profiles.** The variable signs in whichever
  profile runs, so a write under one could go out as another's account. Content, CRM, tracker and calendar writes and
  the `api` group's writes now answer `configuration_error` with `session.shared-token` and the profiles' names; reads
  go on, and one profile writes as before. Unset the variable and sign each profile in, or keep one profile.
- **`ContentRun.source` is optional**, as a channel that publishes on create has none. Code that builds a run is
  unchanged; code that calls `run.source()` checks it first.
