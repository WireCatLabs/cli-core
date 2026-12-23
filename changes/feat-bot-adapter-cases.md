### Added

- **`botAdapterCases` in `./testing`: what every messenger's bot adapter promises about a write.** The cases run the
  CLI's own bot adapter and transport over a fake `fetch`. A refusal inside a 200 must fail, a broken answer must be
  `outcome_unknown` and never sent again, a delete that stops part way must name what is gone, and an option the
  messenger lacks must be refused, not dropped. See
  [ADAPTERS.md](../docs/dev/ADAPTERS.md#running-the-bot-cases).
