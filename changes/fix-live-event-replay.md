### Added

- **`serveEventCases` in `./testing`: a CLI's `serve` saves what it receives.** The cases start the CLI's real `serve`
  over its fake service with no `watch` attached, push a message, an edit and a deletion, and read the store. They also
  push old copies again, before and after a restart (max-cli#1089).
- `saveMessageEvent` saves one live event the way `watch` and `listen` do, for a CLI whose `serve` is its own.

### Fixed

- **An old copy of a message that a messenger pushes again no longer undoes an edit or brings a deleted message back.**
  `watch`, `listen` and `serve` took every push for a fresh read. A message the store marked deleted by mistake now
  comes back only when it is read again (`messages list`), not when it is pushed.
