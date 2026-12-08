### Fixed

- **`serve` no longer keeps one CPU core busy.** Its upkeep rescanned every source's vocabulary for typo correction in
  each 2-second slice. On a store where one scan took longer than the slice, the scan never finished and started again
  at once, so `tg serve` used 92 to 100% of a core all the time. The scan now resumes where it stopped, is kept per
  store file instead of per connection, and runs again only after a source other than messages indexes new words. On
  a real store this dropped serve from 95.6% to 7.4% of a core.
