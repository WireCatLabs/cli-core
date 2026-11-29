### Changed

- **Uses `@wirecat/cli-base` 3.0.0; the peer range is now `^3.0.0`.** A CLI takes this release together with cli-base
  3.0.0. cli-base 3 lets a manifest's `desktop.search`, `desktop.settings` and `desktop.storeInfo` hold a value, so
  code typed on `Manifest` that expects `null` there must change; cli-core itself needed no change. `devices` is now a
  resource word, so the command lint no longer lists `account devices` in its baseline, and the standard's
  vocabulary tables name it.
