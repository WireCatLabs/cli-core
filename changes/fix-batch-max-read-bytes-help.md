### Fixed

- **`batch --help` no longer claims `--max-read-bytes` includes an index pass.** A batch has not indexed since
  searches stopped building the meetings word index; the budget covers only the inputs' own stored-text reads. The
  developer docs ([`STANDARD.md`](../docs/dev/STANDARD.md), [`ARCHITECTURE.md`](../docs/dev/ARCHITECTURE.md),
  [`MEETINGS.md`](../docs/dev/MEETINGS.md)) say the same now.
